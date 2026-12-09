import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../../common/errors';
import { ACTIVE_REQUEST_STATUSES, openQty, transferCoverage } from '../../../core/material-issue/planned-stock';
import { loadFinalCloseFacts } from '../final-close-load';
import { ADJUSTMENT_MESSAGES } from './close-adjustment-rules';
import { RECEIVABLE, TARGET_SELECT, targetRefusal } from './close-adjustment-transfer';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const CANCELLED = 'CANCELLED';

/** 계약 `WorkOrderTransferTargets`. */
export interface TransferTargetsView {
  surplusQty: number | null;
  uomCode: string;
  items: {
    workOrderId: number; workOrderNo: string; statusCode: string; plannedStartAt: string | null; itemCode: string; itemName: string;
    requiredQty: number; unpickedQty: number;
  }[];
}

/**
 * 넘김을 받을 수 있는 W/O(사용자 결정 2026-12-10) — 보내는 W/O 가 가진 자재 LOT 하나를 놓고, 등록 판정(`assertTransferTarget`)과
 * 같은 조건으로 고른다. 계획 시작이 이른 순. `surplusQty` 는 보내는 W/O 에서 그 품목이 계산상 남는 양(POP 넘김 수량의 기본값)이다.
 */
export async function transferTargets(db: Db, workOrderId: bigint, lotId: bigint): Promise<TransferTargetsView> {
  const from = await db.work_order.findUnique({ where: { work_order_id: workOrderId }, select: TARGET_SELECT });
  if (from === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const facts = await loadFinalCloseFacts(db, workOrderId);
  const held = facts.issuedLots.lots.find((lot) => lot.lotId === lotId);
  if (held === undefined || held.tally.issued.plus(held.tally.transferredIn).lessThanOrEqualTo(0)) {
    throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_ISSUED));
  }
  const lot = await db.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { item_id: true, uom: { select: { uom_code: true } } } });
  const diff = facts.reconcile.rows.find((row) => row.itemId === lot.item_id)?.diffQty;
  const surplusQty = diff === undefined || diff === null ? null : Prisma.Decimal.max(diff, ZERO).toNumber();

  const candidates = from.production_line_id === null ? [] : await db.work_order.findMany({
    where: {
      production_line_id: from.production_line_id, status_code: { in: [...RECEIVABLE] }, work_order_id: { not: workOrderId },
      work_order_final_close: { is: null },
    },
    select: { ...TARGET_SELECT, work_order_no: true, planned_start_at: true, item: { select: { item_code: true, item_name: true } } },
    orderBy: [{ planned_start_at: { sort: 'asc', nulls: 'last' } }, { work_order_id: 'asc' }],
  });
  const targets: typeof candidates = [];
  for (const candidate of candidates) {
    if ((await targetRefusal(db, from, candidate, lot.item_id)) === null) targets.push(candidate);
  }

  const lines = await db.material_issue_request_line.findMany({
    where: {
      item_id: lot.item_id,
      material_issue_request: { work_order_id: { in: targets.map((target) => target.work_order_id) }, status_code: { not: CANCELLED } },
    },
    select: {
      material_issue_request_line_id: true, requested_qty: true,
      material_issue_request: { select: { work_order_id: true, status_code: true, closed_at: true } },
      picking_line: { where: { picking_order: { status_code: { not: CANCELLED } } }, select: { picked_qty: true } },
    },
  });
  // 이미 받은 넘김으로 채워진 양은 더 줄어들 것이 없다 — 출고 요청의 예정(`plannedLines`)과 같은 셈.
  const covered = await transferCoverage(db, targets.map((target) => target.work_order_id));
  const sum = (id: bigint, qty: (line: (typeof lines)[number]) => Prisma.Decimal) =>
    lines.filter((line) => line.material_issue_request.work_order_id === id).reduce((total, line) => total.plus(qty(line)), ZERO).toNumber();
  return {
    surplusQty, uomCode: lot.uom.uom_code,
    items: targets.map((target) => ({
      workOrderId: Number(target.work_order_id), workOrderNo: target.work_order_no, statusCode: target.status_code,
      plannedStartAt: target.planned_start_at?.toISOString() ?? null, itemCode: target.item.item_code, itemName: target.item.item_name,
      requiredQty: sum(target.work_order_id, (line) => line.requested_qty),
      // 닫힌 요청은 더 집지 않는다 — 열린 요청의 아직 집지 않은 양만이다.
      unpickedQty: sum(target.work_order_id, (line) => {
        const request = line.material_issue_request;
        const open = ACTIVE_REQUEST_STATUSES.includes(request.status_code) && request.closed_at === null;
        if (!open) return ZERO;
        return openQty(line.requested_qty, line.picking_line.reduce((total, pick) => total.plus(pick.picked_qty), ZERO)).minus(covered.get(line.material_issue_request_line_id) ?? ZERO);
      }),
    })),
  };
}
