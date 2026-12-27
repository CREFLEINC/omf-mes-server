import { Prisma } from '@prisma/client';

import { CANCEL_PENDING_SQL } from './issued-out';

/**
 * W/O 귀속 출고(피처 020 research R-5) — 출고 라인 → 피킹 라인 → 출고 요청 라인 → 출고 요청(`request_type_code = 'WORK_ORDER'`).
 * 생산(투입 검사·최종 마감·반납 귀속·소모 조정)은 피킹·출고 줄을 이 조회와 SQL 조각으로만 읽는다(I-8 §9-4 인계 규약을 대신한다).
 * 피킹 지시는 출고 요청 하나 = W/O 하나이고 부분 출고는 분할 LOT 이 되므로(008) 현장에 나간 LOT 하나는 W/O 하나의 것이다.
 * 보충(REPLENISHMENT) 요청 출고는 W/O 에 귀속되지 않는다.
 */

/** `logistics.goods_issue_line gil` 뒤에 붙이는 경로 — 요청 쪽은 LEFT 라 W/O 경로가 아닌 줄도 남는다(반납 귀속 후보). */
export const ISSUE_REQUEST_PATH = Prisma.sql`
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
      LEFT JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
      LEFT JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
      LEFT JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id`;

/** W/O 귀속 출고 줄 — 전기됐고 취소 안 된 W/O 요청 경로. `ISSUE_REQUEST_PATH` 와 함께 쓴다. */
export const WORK_ORDER_ISSUE_POSTED = Prisma.sql`gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL
       AND mir.request_type_code = 'WORK_ORDER' AND mir.work_order_id IS NOT NULL`;

/** W/O 귀속 출고 한 줄 — 수량·단위는 출고 줄 그대로, `lotUomId` 는 LOT 재고 단위. */
export interface WorkOrderIssueLine {
  goodsIssueLineId: bigint;
  itemId: bigint;
  lotId: bigint;
  lotNo: string;
  lotUomId: bigint;
  lotTypeCode: string;
  qty: Prisma.Decimal;
  uomId: bigint;
  issuedAt: Date;
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

interface Row {
  work_order_id: bigint; goods_issue_line_id: bigint; item_id: bigint; lot_id: bigint; lot_no: string; lot_uom_id: bigint; lot_type_code: string;
  issue_qty: Prisma.Decimal; uom_id: bigint; issued_at: Date;
}

/** W/O 조건 — 한 건이면 `=` 로 건다. 투입 스캔처럼 한 건만 읽는 자리의 실행 계획을 여러 건 읽기 때문에 바꾸지 않는다. */
export const workOrderIs = (column: Prisma.Sql, workOrderIds: readonly bigint[]): Prisma.Sql =>
  (workOrderIds.length === 1 ? Prisma.sql`${column} = ${workOrderIds[0]}` : Prisma.sql`${column} = ANY(${[...workOrderIds]}::bigint[])`);

/** 여러 W/O 를 한 번에 읽은 줄을 W/O 마다 나눈다 — W/O 안의 순서는 읽은 순서 그대로다. */
export function byWorkOrder<R extends { work_order_id: bigint }, T>(rows: readonly R[], view: (row: R) => T): Map<bigint, T[]> {
  const groups = new Map<bigint, T[]>();
  for (const row of rows) {
    const group = groups.get(row.work_order_id);
    if (group === undefined) groups.set(row.work_order_id, [view(row)]);
    else group.push(view(row));
  }
  return groups;
}

function readIssueLines(db: Db, workOrderIds: readonly bigint[], lots: Prisma.Sql): Promise<Row[]> {
  return db.$queryRaw<Row[]>`
    SELECT mir.work_order_id, gil.goods_issue_line_id, gil.item_id, gil.lot_id, l.lot_no, l.uom_id AS lot_uom_id, l.lot_type_code,
           gil.issue_qty, gil.uom_id, gi.issued_at
      FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
      JOIN trace.lot l ON l.lot_id = gil.lot_id
     WHERE ${workOrderIs(Prisma.sql`mir.work_order_id`, workOrderIds)} AND ${WORK_ORDER_ISSUE_POSTED} ${lots}
     ORDER BY gi.issued_at, gil.goods_issue_line_id`;
}

const issueLine = (row: Row): WorkOrderIssueLine => ({
  goodsIssueLineId: row.goods_issue_line_id, itemId: row.item_id, lotId: row.lot_id, lotNo: row.lot_no, lotUomId: row.lot_uom_id,
  lotTypeCode: row.lot_type_code, qty: new Prisma.Decimal(row.issue_qty), uomId: row.uom_id, issuedAt: row.issued_at,
});

/** 그 W/O 귀속 출고 줄, 출고 시각 순(같으면 줄 id 순). `lotIds` 를 주면 그 LOT 만. */
export async function workOrderIssueLines(db: Db, workOrderId: bigint, options: { lotIds?: readonly bigint[] } = {}): Promise<WorkOrderIssueLine[]> {
  if (options.lotIds !== undefined && options.lotIds.length === 0) return [];
  const lots = options.lotIds === undefined ? Prisma.empty : Prisma.sql`AND gil.lot_id = ANY(${[...new Set(options.lotIds)]}::bigint[])`;
  return (await readIssueLines(db, [workOrderId], lots)).map(issueLine);
}

/** `workOrderIssueLines` 를 여러 W/O 에 한 번에 — 출고가 없는 W/O 는 빠진다. */
export async function workOrderIssueLinesMany(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, WorkOrderIssueLine[]>> {
  return byWorkOrder(await readIssueLines(db, workOrderIds, Prisma.empty), issueLine);
}

/** 그 W/O 출고 중 취소를 요청하고 아직 끝나지 않은 것의 LOT 번호 — 위 조회(`WORK_ORDER_ISSUE_POSTED`)에는 나오지 않는다. 없는 W/O 는 빠진다. */
export async function cancelPendingLotNosMany(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, string[]>> {
  return byWorkOrder(await db.$queryRaw<{ work_order_id: bigint; lot_no: string }[]>`
    SELECT DISTINCT mir.work_order_id, l.lot_no
      FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
      JOIN trace.lot l ON l.lot_id = gil.lot_id
     WHERE ${workOrderIs(Prisma.sql`mir.work_order_id`, workOrderIds)} AND mir.request_type_code = 'WORK_ORDER' AND ${CANCEL_PENDING_SQL}
     ORDER BY mir.work_order_id, l.lot_no`, (row) => row.lot_no);
}
