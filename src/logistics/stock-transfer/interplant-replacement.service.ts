import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { ReplacementTransfer, ReturnTransferCandidate, returnTransferCandidatesOf } from './interplant-replacement';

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

const maxQtyOf = (row: ReturnTransferCandidate): Prisma.Decimal => row.returnedQty.minus(row.elsewhereQty);

/** 「지난번 반송의 교환품」 표시 — 공장간 이동을 이을 수 있는 지난번 반송을 보여 준다(사용자 결정 2026-12-25). */
@Injectable()
export class InterPlantReplacementService {
  constructor(private readonly prisma: PrismaService) {}

  /** `GET /logistics/stock-transfers/{id}/replacement-candidates` — 「반품만」으로 반송한 건도 후보다(교환품이 실제로 왔으면 사람이 잇는다). */
  async candidates(stockTransferId: number): Promise<StockTransferReplacementCandidateView[]> {
    const target = await targetOf(this.prisma, BigInt(stockTransferId));
    if (target === undefined) throw new NotFoundException('없는 재고 이동입니다.');
    return (await returnTransferCandidatesOf(this.prisma, target)).map(candidateView);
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
