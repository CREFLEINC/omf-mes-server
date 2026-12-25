import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { LockedInboundLot, assertEditable } from './inbound-lot-allocation.service';
import { recordInboundLotEvent } from './inbound-lot-event';
import { assertVersion } from './inbound-lot-finalizable';
import { InboundLotDetailView, InboundLotQueryService } from './inbound-lot-query.service';
import { ReturnCandidate, lockReturnIssues, returnCandidatesOf } from './inbound-lot-replacement';
import { returnedQtyByInboundLot } from './inbound-lot-return';

/** 계약 `InboundLotReplacementReplace`. */
export interface InboundLotReplacementReplace {
  versionNo: number;
  replacements: { goodsIssueId: number; qty: number }[];
}

/** 계약 `InboundLotReplacementCandidate`. */
export interface InboundLotReplacementCandidateView {
  goodsIssueId: number;
  goodsIssueNo: string;
  issuedAt: string;
  returnPlanCode: string | null;
  replacementExpected: boolean | null;
  nonconformanceId: number | null;
  nonconformanceNo: string | null;
  returnedQty: number;
  thisLotQty: number;
  maxQty: number;
  withoutPo: boolean;
}

const ZERO = new Prisma.Decimal(0);
const maxQtyOf = (row: ReturnCandidate): Prisma.Decimal => row.returnedQty.minus(row.elsewhereQty);

/** 입고 마감 화면(W-01-16)의 「지난번 반품의 교환품」 표시 — 입하 마감이 자동으로 붙인 것을 사람이 고친다(사용자 결정 2026-12-25). */
@Injectable()
export class InboundLotReplacementService {
  constructor(private readonly prisma: PrismaService, private readonly queries: InboundLotQueryService) {}

  /** `GET /logistics/inbound-lots/{id}/replacement-candidates` — 「반품만」으로 처분한 건도 후보다(교환품이 실제로 왔으면 사람이 잇는다). */
  async candidates(inboundLotId: number): Promise<InboundLotReplacementCandidateView[]> {
    const target = await this.prisma.inbound_lot.findUnique({
      where: { inbound_lot_id: BigInt(inboundLotId) }, select: { inbound_lot_id: true, plant_id: true, supplier_id: true, item_id: true, uom_id: true },
    });
    if (target === null) throw new NotFoundException('없는 입하 LOT 입니다.');
    return (await returnCandidatesOf(this.prisma, target)).map((row) => ({
      goodsIssueId: Number(row.goodsIssueId), goodsIssueNo: row.goodsIssueNo, issuedAt: row.issuedAt.toISOString(),
      returnPlanCode: row.returnPlanCode, replacementExpected: row.replacementExpected,
      nonconformanceId: row.nonconformanceId === null ? null : Number(row.nonconformanceId), nonconformanceNo: row.nonconformanceNo,
      returnedQty: Number(row.returnedQty), thisLotQty: Number(row.thisLotQty), maxQty: Number(maxQtyOf(row)), withoutPo: row.withoutPo,
    }));
  }

  /** `PUT /logistics/inbound-lots/{id}/replacements` — 표시 전체 교체. */
  async replace(inboundLotId: number, body: InboundLotReplacementReplace, appUserId: number): Promise<InboundLotDetailView> {
    const id = BigInt(inboundLotId);
    await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<LockedInboundLot[]>`
        SELECT inbound_lot_id, plant_id, supplier_id, item_id, uom_id, status_code, erp_send_mode_code, version_no,
               inbound_receipt_line_id, received_closed_at
          FROM trace.inbound_lot WHERE inbound_lot_id = ${id} FOR UPDATE`;
      if (locked === undefined) throw new NotFoundException('없는 입하 LOT 입니다.');
      assertVersion(locked.version_no, body.versionNo);
      assertEditable(locked);
      await lockReturnIssues(tx, locked.plant_id);
      const line = await tx.inbound_receipt_line.findUniqueOrThrow({
        where: { inbound_receipt_line_id: locked.inbound_receipt_line_id },
        select: { received_qty: true, inbound_receipt_po_allocation: { select: { allocated_qty: true } } },
      });
      const candidates = await returnCandidatesOf(tx, locked);
      const next = validate(body.replacements, candidates, line.received_qty);

      // P/O 없이 받는 교환 수량이 늘면 P/O 에 올릴 수 있는 자리가 준다 — 배정을 자동으로 깎지 않고 사람이 먼저 줄이게 한다.
      const allocated = line.inbound_receipt_po_allocation.reduce((sum, row) => sum.plus(row.allocated_qty), ZERO);
      const withoutPo = candidates.reduce((sum, row) => (row.withoutPo ? sum.plus(next.get(row.goodsIssueId) ?? ZERO) : sum), ZERO);
      const room = line.received_qty.minus((await returnedQtyByInboundLot(tx, [id])).get(id) ?? ZERO).minus(withoutPo);
      if (allocated.greaterThan(room)) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [field('replacements', ERROR_CODE.RANGE,
          `P/O 없이 받는 교환 수량이 ${withoutPo.toString()} 이 되면 P/O 에 올릴 수 있는 수량은 ${room.toString()} 인데 지금 배정이 ${allocated.toString()} 입니다. P/O 배정을 먼저 줄이세요.`)]);
      }

      const by = BigInt(appUserId);
      const before = candidates.filter((row) => row.thisLotQty.greaterThan(0));
      for (const row of candidates) {
        const qty = next.get(row.goodsIssueId) ?? ZERO;
        // 수량이 그대로면 자동 표시 여부도 그대로 둔다.
        if (qty.equals(row.thisLotQty)) continue;
        await tx.inbound_lot_replacement.deleteMany({ where: { inbound_lot_id: id, goods_issue_id: row.goodsIssueId } });
        if (qty.greaterThan(0)) {
          await tx.inbound_lot_replacement.create({
            data: { inbound_lot_id: id, goods_issue_id: row.goodsIssueId, replaced_qty: qty, linked_automatically: false, created_by: by },
          });
        }
      }
      await tx.inbound_lot.update({ where: { inbound_lot_id: id }, data: { version_no: { increment: 1 }, updated_by: by } });
      await recordInboundLotEvent(tx, id, 'REPLACEMENT_EDITED', { appUserId }, {
        before: before.map((row) => ({ goodsIssueId: String(row.goodsIssueId), qty: row.thisLotQty.toString() })),
        after: [...next].map(([goodsIssueId, qty]) => ({ goodsIssueId: String(goodsIssueId), qty: qty.toString() })),
      }, new Date());
    });
    return this.queries.get(inboundLotId);
  }
}

/** 새 표시(반품 출고 → 수량). 후보 · `0 < qty ≤ 그 반품의 남은 수량` · 같은 출고 한 번 · 합 ≤ 입하 수량 — 어긋나면 400. */
function validate(
  replacements: InboundLotReplacementReplace['replacements'], candidates: ReturnCandidate[], receivedQty: Prisma.Decimal,
): Map<bigint, Prisma.Decimal> {
  const byIssue = new Map(candidates.map((row) => [row.goodsIssueId, row]));
  const next = new Map<bigint, Prisma.Decimal>();
  const errors: ErrorItem[] = [];
  let total = ZERO;
  for (const [index, replacement] of replacements.entries()) {
    const goodsIssueId = BigInt(replacement.goodsIssueId);
    const qty = new Prisma.Decimal(replacement.qty);
    const at = `replacements[${String(index)}]`;
    const candidate = byIssue.get(goodsIssueId);
    if (next.has(goodsIssueId)) {
      errors.push(field(`${at}.goodsIssueId`, ERROR_CODE.INVALID, '같은 반품 출고가 두 번 있습니다.'));
    } else if (candidate === undefined) {
      errors.push(field(`${at}.goodsIssueId`, ERROR_CODE.INVALID, '같은 공장·공급사·품목으로 나간 공급사 반품 출고가 아닙니다.'));
    } else if (qty.lessThanOrEqualTo(0) || qty.greaterThan(maxQtyOf(candidate))) {
      errors.push(field(`${at}.qty`, ERROR_CODE.RANGE, `0 보다 크고 이 반품의 남은 수량(${maxQtyOf(candidate).toString()}) 이하여야 합니다.`));
    }
    next.set(goodsIssueId, qty);
    total = total.plus(qty);
  }
  if (errors.length === 0 && total.greaterThan(receivedQty)) {
    errors.push(field('replacements', ERROR_CODE.RANGE, `교환품 수량 합(${total.toString()})이 입하 수량(${receivedQty.toString()})을 넘습니다.`));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return next;
}
