import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { lateWorkingDays } from '../../core/calendar/issue-work-date';
import { ISSUED_OUT_SQL } from '../../core/material-issue/issued-out';
import { localDate } from '../../planning/production-plan/plan-window';

type Db = Prisma.TransactionClient;

export type ReceiptState = 'IN_TRANSIT' | 'PARTIAL' | 'RECEIVED';

/** 다른 창고로 보내는 지시서의 수령 상태(omf-mes-client#3140 · 사용자 결정 2026-12-28). 아직 안 보냈으면 없다. */
export interface OrderReceipt {
  stateCode: ReceiptState;
  /** 받을 것이 남았는가 — 보낸 만큼 다 받았어도 더 보낼 것이 있으면 상태는 PARTIAL 이고 이 값은 거짓이다. */
  waiting: boolean;
  /** 아직 안 받은 출고 가운데 가장 이른 일시. 다 받았으면 마지막 출고의 일시. */
  issuedAt: Date;
  lateDays: number;
}

interface Row {
  picking_order_id: bigint; status_code: string; to_plant_id: bigint; to_timezone_code: string;
  waiting: boolean; received: boolean; waiting_date: Date | null; waiting_since: Date | null; last_issued_at: Date;
}

/**
 * 지시서(`po`)에서 받을 창고(`tw`)로 나간 출고 줄(`gil` · 전표 `gi` · 원장 줄 `tl`)과 그 받은 양 · 남은 양(`q`).
 * 남은 양은 이동 중 재고 조회(`InTransitService`)와 같은 식이다 — 보낸 − 받은(취소 안 된 수령) − 처리 끝난 양. 이동 중을 쓰기 전에 보낸
 * 출고(`in_transit` 아님)는 확정 때 이미 받을 창고에 섰다. 취소 결재를 기다리는 출고는 아직 나간 것이다(`ISSUED_OUT`).
 * 합계를 `CASE` 안 하위 질의로 되돌리지 않는다 — PostgreSQL 이 펼쳐 `q` 를 쓰는 자리마다 다시 더한다(줄마다 7번).
 */
export const SENT_TO_OTHER_WAREHOUSE = Prisma.sql`
  logistics.picking_order po
  JOIN logistics.material_issue_request r
    ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND r.material_issue_request_id = po.source_document_id
  JOIN mdm.location dl ON dl.location_id = r.destination_location_id
  JOIN mdm.warehouse tw ON tw.warehouse_id = dl.warehouse_id AND tw.warehouse_id <> po.warehouse_id
  JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'PICKING_ORDER' AND gi.source_document_id = po.picking_order_id
  JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id AND ${ISSUED_OUT_SQL}
  JOIN inventory.inventory_transaction_line tl ON tl.inventory_transaction_line_id = gil.inventory_transaction_line_id
  LEFT JOIN LATERAL (
    SELECT SUM(srl.received_qty) AS qty
      FROM logistics.shopfloor_receipt_line srl
      JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
     WHERE gi.in_transit AND srl.goods_issue_line_id = gil.goods_issue_line_id AND sr.status_code <> 'CANCELLED'
  ) got ON true
  LEFT JOIN LATERAL (
    SELECT SUM(x.qty) AS qty FROM logistics.in_transit_resolution x
     WHERE gi.in_transit AND x.goods_issue_line_id = gil.goods_issue_line_id AND x.status_code = 'DONE'
  ) done ON true
  CROSS JOIN LATERAL (
    SELECT CASE WHEN gi.in_transit THEN COALESCE(got.qty, 0) ELSE gil.issue_qty END AS received_qty,
           CASE WHEN gi.in_transit THEN gil.issue_qty - COALESCE(got.qty, 0) - COALESCE(done.qty, 0) ELSE 0 END AS left_qty
  ) q`;

export async function orderReceipts(db: Db, pickingOrderIds: readonly bigint[]): Promise<Map<bigint, OrderReceipt>> {
  if (pickingOrderIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Row[]>`
    SELECT po.picking_order_id, po.status_code, tw.plant_id AS to_plant_id, p.timezone_code AS to_timezone_code,
           bool_or(q.left_qty > 0) AS waiting, bool_or(q.received_qty > 0) AS received,
           MIN(tl.business_date) FILTER (WHERE q.left_qty > 0) AS waiting_date,
           MIN(gi.issued_at) FILTER (WHERE q.left_qty > 0) AS waiting_since, MAX(gi.issued_at) AS last_issued_at
      FROM ${SENT_TO_OTHER_WAREHOUSE}
      JOIN mdm.plant p ON p.plant_id = tw.plant_id
     WHERE po.picking_order_id = ANY(${[...pickingOrderIds]}::bigint[])
     GROUP BY po.picking_order_id, tw.plant_id, p.timezone_code`;
  const lateOf = await lateDaysByPlant(db, rows);
  return new Map(rows.map((row) => [row.picking_order_id, {
    stateCode: stateOf(row), waiting: row.waiting, issuedAt: row.waiting_since ?? row.last_issued_at, lateDays: lateOf(row),
  }]));
}

/** 열린 지시서는 더 보낼 것이 있다 — 지금까지 보낸 것을 다 받았어도 수령이 끝난 것이 아니다. */
function stateOf(row: Row): ReceiptState {
  if (row.waiting) return row.received ? 'PARTIAL' : 'IN_TRANSIT';
  return row.status_code === 'REGISTERED' ? 'PARTIAL' : 'RECEIVED';
}

/** 받을 창고 공장의 현지 오늘과 주간 근무일로 센다(이동 중 재고 조회와 같다). */
async function lateDaysByPlant(db: Db, rows: readonly Row[]): Promise<(row: Row) => number> {
  const calendars = new Map<bigint, { today: string; days: 5 | 6 }>();
  for (const row of rows) {
    if (calendars.has(row.to_plant_id)) continue;
    const today = localDate(new Date(), row.to_timezone_code);
    calendars.set(row.to_plant_id, { today, days: await weeklyWorkingDays(db, row.to_plant_id, today) });
  }
  return (row) => {
    const calendar = calendars.get(row.to_plant_id);
    if (calendar === undefined || row.waiting_date === null) return 0;
    return lateWorkingDays(row.waiting_date.toISOString().slice(0, 10), calendar.today, calendar.days);
  };
}

/**
 * 받을 것이 남은 지시서 모두. 이동 중 재고에서 거꾸로 찾는다 — 다 받은 출고는 계속 쌓이지만 이동 중 재고는 늘 적다
 * (`partiallyReceivedIssueIds` 와 같은 길).
 */
export async function waitingReceipts(db: Db): Promise<Map<bigint, OrderReceipt>> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT DISTINCT gi.source_document_id AS id
      FROM inventory.inventory_balance b
      JOIN logistics.goods_issue_line gil ON gil.lot_id = b.lot_id
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
     WHERE b.inventory_status_code = 'IN_TRANSIT' AND b.on_hand_qty > 0
       AND gi.in_transit AND gi.source_document_type_code = 'PICKING_ORDER' AND ${ISSUED_OUT_SQL}`;
  const receipts = await orderReceipts(db, rows.map((row) => row.id));
  return new Map([...receipts].filter(([, receipt]) => receipt.waiting));
}

/** 계약 `PickingItem` 의 보낸 · 받은 · 안 받은 양. 다른 창고로 보내는 지시서가 아니면 양은 null 이다. */
export interface ItemReceiptView {
  issuedQty: number | null;
  receivedQty: number | null;
  inTransitQty: number | null;
  inTransitLots: { lotId: number; lotNo: string; qty: number }[];
}

interface SentLine {
  item_id: bigint; material_issue_request_line_id: bigint | null; lot_id: bigint; lot_no: string;
  issue_qty: Prisma.Decimal; received_qty: Prisma.Decimal; left_qty: Prisma.Decimal;
}

/** 품목마다 보낸 양과 받은 양. `needItem` 은 재생재 줄을 신재 품목으로 센다(`needItemOf`) — 집은 양과 같은 품목에 든다. */
export async function itemReceipts(
  db: Db, pickingOrderId: bigint, needItem: (line: { item_id: bigint; material_issue_request_line_id: bigint | null }) => bigint,
): Promise<(itemId: bigint) => ItemReceiptView> {
  const lines = await db.$queryRaw<SentLine[]>`
    SELECT gil.item_id, pl.material_issue_request_line_id, gil.lot_id, l.lot_no, gil.issue_qty, q.received_qty, q.left_qty
      FROM ${SENT_TO_OTHER_WAREHOUSE}
      JOIN trace.lot l ON l.lot_id = gil.lot_id
      LEFT JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
     WHERE po.picking_order_id = ${pickingOrderId}
     ORDER BY gi.issued_at, gil.goods_issue_line_id`;
  const sum = (own: readonly SentLine[], column: 'issue_qty' | 'received_qty' | 'left_qty') =>
    own.reduce((total, line) => total.plus(line[column]), new Prisma.Decimal(0)).toNumber();
  return (itemId) => {
    const own = lines.filter((line) => needItem(line) === itemId);
    const left = own.filter((line) => line.left_qty.greaterThan(0));
    return {
      issuedQty: sum(own, 'issue_qty'), receivedQty: sum(own, 'received_qty'), inTransitQty: sum(own, 'left_qty'),
      inTransitLots: [...new Set(left.map((line) => line.lot_id))].map((lotId) => {
        const lot = left.filter((line) => line.lot_id === lotId);
        return { lotId: Number(lotId), lotNo: lot[0].lot_no, qty: sum(lot, 'left_qty') };
      }),
    };
  };
}

export const NO_ITEM_RECEIPT: ItemReceiptView = { issuedQty: null, receivedQty: null, inTransitQty: null, inTransitLots: [] };
