import { Prisma } from '@prisma/client';

import { MATERIAL_LOT_BATCH_SOURCE, PREISSUED_LIFECYCLE, VOIDED_LIFECYCLE } from '../../core/lot';
import { CLOSED_ORDER_STATUSES } from '../purchase-order/purchase-order-receipt';

/** 라벨 LOT 을 지금 입하 등록할 수 없는 이유 — 받기의 거절과 등록 전 조회(`material-lots/lookup`)가 같은 판정을 쓴다. */
export type ReceiveRejectionCode = 'ALREADY_RECEIVED' | 'VOIDED' | 'NOT_MATERIAL_LOT' | 'PURCHASE_ORDER_FULLY_RECEIVED';

const MATERIAL_LOT_TYPE = 'MATERIAL';

/** 자동 LOT 을 만들 때 정한 P/O 라인 — 다 받았거나 취소·닫혔으면 받기가 거절한다. */
export interface PlanLineFacts {
  lot_id: bigint;
  purchase_order_no: string;
  fully_received: boolean;
}

interface ReceivableLotFacts {
  lot_type_code: string;
  source_type_code: string;
  lifecycle_status_code: string | null;
}

/**
 * 「다 받음」 = 받은 양 ≥ 발주(초과 허용 뺌 — 라벨을 남은 양만큼 만든다 · 사용자 2026-12-14), 또는 라인 취소·P/O 닫힘.
 * 받은 양은 입하 마감 때 배정으로 오르므로 입하 중인 다른 LOT 은 아직 세지 않는다.
 */
export async function readPlanLines(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[]): Promise<Map<bigint, PlanLineFacts>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<PlanLineFacts[]>`
    SELECT p.lot_id, po.purchase_order_no,
           (pol.received_qty >= pol.ordered_qty OR pol.cancelled_at IS NOT NULL
             OR po.status_code IN (${Prisma.join(CLOSED_ORDER_STATUSES)})) AS fully_received
      FROM trace.material_lot_po_plan p
      JOIN logistics.purchase_order_line pol ON pol.purchase_order_line_id = p.purchase_order_line_id
      JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
     WHERE p.lot_id IN (${Prisma.join(lotIds.map((id) => Prisma.sql`${id}::bigint`))})`;
  return new Map(rows.map((row) => [row.lot_id, row]));
}

/** 대기 자재 관리 LOT 이고 그 P/O 라인이 다 입하되지 않았으면 `null`(받을 수 있다). */
export function receiveRejectionOf(row: ReceivableLotFacts, plan: PlanLineFacts | undefined): ReceiveRejectionCode | null {
  if (row.lot_type_code !== MATERIAL_LOT_TYPE) return 'NOT_MATERIAL_LOT';
  if (row.lifecycle_status_code === VOIDED_LIFECYCLE) return 'VOIDED';
  if (row.lifecycle_status_code === PREISSUED_LIFECYCLE && row.source_type_code === MATERIAL_LOT_BATCH_SOURCE) {
    return plan?.fully_received === true ? 'PURCHASE_ORDER_FULLY_RECEIVED' : null;
  }
  return 'ALREADY_RECEIVED';
}
