import { Prisma } from '@prisma/client';

const POSTED = 'POSTED';
const CANCEL_REQUESTED = 'CANCEL_REQUESTED';

/**
 * 재고에서 나간 출고 줄 — 취소를 요청했어도 취소가 끝나기 전까지는 나간 것이다(사용자 결정 2026-12-20).
 * 전기 전에 취소를 요청한 전표는 나간 적이 없어, 취소 요청 중이면 원장 줄이 있는 것만 센다.
 */
export const ISSUED_OUT = {
  OR: [
    { goods_issue: { status_code: POSTED, cancelled_at: null } },
    { goods_issue: { status_code: CANCEL_REQUESTED }, inventory_transaction_line_id: { not: null } },
  ],
} satisfies Prisma.goods_issue_lineWhereInput;

/** 나갔고 취소가 끝나지 않은 출고 줄 — 출고 줄은 `gil`, 출고 전표는 `gi` 다. */
export const CANCEL_PENDING_SQL = Prisma.sql`(gi.status_code = ${CANCEL_REQUESTED} AND gil.inventory_transaction_line_id IS NOT NULL)`;

/** `ISSUED_OUT` 과 같은 조건의 SQL. */
export const ISSUED_OUT_SQL = Prisma.sql`(gi.status_code = ${POSTED} OR ${CANCEL_PENDING_SQL})`;

/** 피킹 줄(`pl`) 하나에서 나간 양. */
export const PICKING_LINE_ISSUED_SQL = Prisma.sql`COALESCE((SELECT sum(gil.issue_qty) FROM logistics.goods_issue_line gil
    JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
   WHERE gil.picking_line_id = pl.picking_line_id AND ${ISSUED_OUT_SQL}), 0)`;
