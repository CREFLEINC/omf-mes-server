import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ReplacementTransfer, ReturnTransferCandidate, lockReturnTransfers, receivedByItem, returnTransferCandidatesOf,
} from './interplant-replacement';

/** 계약 `StockTransferReplacementReplace`. */
export interface StockTransferReplacementReplace {
  replacements: { returnStockTransferId: number; qty: number }[];
}

/** 계약 `StockTransferReplacementCandidate`. */
export interface StockTransferReplacementCandidateView {
  returnStockTransferId: number;
  returnStockTransferNo: string;
  shippedAt: string;
  itemId: number;
  returnPlanCode: string | null;
  nonconformanceId: number;
  nonconformanceNo: string;
  returnedQty: number;
  thisTransferQty: number;
  maxQty: number;
}

const ZERO = new Prisma.Decimal(0);
const maxQtyOf = (row: ReturnTransferCandidate): Prisma.Decimal => row.returnedQty.minus(row.elsewhereQty);

/** 「지난번 반송의 교환품」 표시 — 공장간 이동의 도착 확정이 자동으로 붙인 것을 사람이 고친다(사용자 결정 2026-12-25). */
@Injectable()
export class InterPlantReplacementService {
  constructor(private readonly prisma: PrismaService) {}

  /** `GET /logistics/stock-transfers/{id}/replacement-candidates` — 「반품만」으로 반송한 건도 후보다(교환품이 실제로 왔으면 사람이 잇는다). */
  async candidates(stockTransferId: number): Promise<StockTransferReplacementCandidateView[]> {
    const target = await targetOf(this.prisma, BigInt(stockTransferId));
    if (target === undefined) throw new NotFoundException('없는 재고 이동입니다.');
    return (await returnTransferCandidatesOf(this.prisma, target)).map(candidateView);
  }

  /** `PUT /logistics/stock-transfers/{id}/replacements` — 표시 전체 교체. */
  async replace(stockTransferId: number, body: StockTransferReplacementReplace, appUserId: number): Promise<StockTransferReplacementCandidateView[]> {
    const id = BigInt(stockTransferId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM logistics.stock_transfer WHERE stock_transfer_id = ${id} FOR UPDATE`;
      const target = await targetOf(tx, id);
      if (target === undefined) throw new NotFoundException('없는 재고 이동입니다.');
      if (target.fromPlantId === target.toPlantId || target.isReturn || !target.arrived) {
        throw one(field('stockTransferId', ERROR_CODE.STATE_LOCKED, '도착 확정한 공장간 이동에만 교환품 표시를 붙입니다.'));
      }
      await lockReturnTransfers(tx, target);
      const candidates = await returnTransferCandidatesOf(tx, target);
      const next = validate(body.replacements, candidates, await receivedByItem(tx, id));

      const by = BigInt(appUserId);
      for (const row of candidates) {
        const qty = next.get(row.returnStockTransferId) ?? ZERO;
        // 수량이 그대로면 자동 표시 여부도 그대로 둔다.
        if (qty.equals(row.thisQty)) continue;
        await tx.stock_transfer_replacement.deleteMany({ where: { stock_transfer_id: id, return_stock_transfer_id: row.returnStockTransferId } });
        if (qty.greaterThan(0)) {
          await tx.stock_transfer_replacement.create({
            data: { stock_transfer_id: id, return_stock_transfer_id: row.returnStockTransferId, replaced_qty: qty, linked_automatically: false, created_by: by },
          });
        }
      }
      return (await returnTransferCandidatesOf(tx, target)).map(candidateView);
    });
  }
}

async function targetOf(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>, stockTransferId: bigint,
): Promise<(ReplacementTransfer & { isReturn: boolean; arrived: boolean }) | undefined> {
  const [row] = await db.$queryRaw<{ from_plant_id: bigint; to_plant_id: bigint; is_return: boolean; arrived: boolean }[]>`
    SELECT fw.plant_id AS from_plant_id, tw.plant_id AS to_plant_id, t.return_decision_id IS NOT NULL AS is_return, t.received_at IS NOT NULL AS arrived
      FROM logistics.stock_transfer t
      JOIN mdm.warehouse fw ON fw.warehouse_id = t.from_warehouse_id
      JOIN mdm.warehouse tw ON tw.warehouse_id = t.to_warehouse_id
     WHERE t.stock_transfer_id = ${stockTransferId}`;
  return row === undefined ? undefined
    : { stockTransferId, fromPlantId: row.from_plant_id, toPlantId: row.to_plant_id, isReturn: row.is_return, arrived: row.arrived };
}

const candidateView = (row: ReturnTransferCandidate): StockTransferReplacementCandidateView => ({
  returnStockTransferId: Number(row.returnStockTransferId), returnStockTransferNo: row.returnStockTransferNo, shippedAt: row.shippedAt.toISOString(),
  itemId: Number(row.itemId), returnPlanCode: row.returnPlanCode, nonconformanceId: Number(row.nonconformanceId), nonconformanceNo: row.nonconformanceNo,
  returnedQty: Number(row.returnedQty), thisTransferQty: Number(row.thisQty), maxQty: Number(maxQtyOf(row)),
});

/** 새 표시(반송 → 수량). 후보 · `0 < qty ≤ 그 반송의 남은 수량` · 같은 반송 한 번 · 품목마다 합 ≤ 받은 수량 — 어긋나면 400. */
function validate(
  replacements: StockTransferReplacementReplace['replacements'], candidates: ReturnTransferCandidate[], received: Map<bigint, Prisma.Decimal>,
): Map<bigint, Prisma.Decimal> {
  const byReturn = new Map(candidates.map((row) => [row.returnStockTransferId, row]));
  const next = new Map<bigint, Prisma.Decimal>();
  const totals = new Map<bigint, Prisma.Decimal>();
  const errors: ErrorItem[] = [];
  for (const [index, replacement] of replacements.entries()) {
    const returnId = BigInt(replacement.returnStockTransferId);
    const qty = new Prisma.Decimal(replacement.qty);
    const at = `replacements[${String(index)}]`;
    const candidate = byReturn.get(returnId);
    if (next.has(returnId)) {
      errors.push(field(`${at}.returnStockTransferId`, ERROR_CODE.INVALID, '같은 반송이 두 번 있습니다.'));
    } else if (candidate === undefined) {
      errors.push(field(`${at}.returnStockTransferId`, ERROR_CODE.INVALID, '이 이동이 받은 품목을 보낸 공장으로 돌려보낸 반송이 아닙니다.'));
    } else if (qty.lessThanOrEqualTo(0) || qty.greaterThan(maxQtyOf(candidate))) {
      errors.push(field(`${at}.qty`, ERROR_CODE.RANGE, `0 보다 크고 이 반송의 남은 수량(${maxQtyOf(candidate).toString()}) 이하여야 합니다.`));
    } else {
      totals.set(candidate.itemId, (totals.get(candidate.itemId) ?? ZERO).plus(qty));
    }
    next.set(returnId, qty);
  }
  if (errors.length === 0) {
    for (const [itemId, total] of totals) {
      const got = received.get(itemId) ?? ZERO;
      if (total.greaterThan(got)) {
        errors.push(field('replacements', ERROR_CODE.RANGE, `교환품 수량 합(${total.toString()})이 이 이동이 받은 수량(${got.toString()})을 넘습니다.`));
      }
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return next;
}
