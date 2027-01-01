import { Prisma } from '@prisma/client';

/** 대차 라벨의 발행 대상 유형 — `app.document_issue_log.target_type_code`. */
export const PICKING_CART_TARGET = 'PICKING_CART';

/** 라벨을 찍은 대차(별칭 `c`) — 실패로 보고된 인쇄는 뺀다. */
export const CART_PRINTED = Prisma.sql`EXISTS (
  SELECT 1 FROM app.document_issue_log d
   WHERE d.target_type_code = ${PICKING_CART_TARGET} AND d.target_id = c.picking_cart_id AND d.print_outcome_code IS DISTINCT FROM 'FAILED')`;

/** 대차(별칭 `c`)에 실은 수량. */
export const CART_QTY = Prisma.sql`(SELECT COALESCE(SUM(cl.qty), 0) FROM logistics.picking_cart_lot cl WHERE cl.picking_cart_id = c.picking_cart_id)`;

/** 더 실을 자재가 없는 대차(별칭 `c`) — 가득 찼거나, 마감했거나, 그 요청 줄을 다 집었다. 이런 대차만 출고한다. */
export const CART_SETTLED = Prisma.sql`(c.closed_at IS NOT NULL OR ${CART_QTY} >= c.cart_load_qty
  OR (SELECT SUM(pl.picked_qty) FROM logistics.picking_line pl JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
       WHERE pl.material_issue_request_line_id = c.material_issue_request_line_id AND po.status_code <> 'CANCELLED')
     >= (SELECT rl.requested_qty FROM logistics.material_issue_request_line rl WHERE rl.material_issue_request_line_id = c.material_issue_request_line_id))`;

/** 라벨을 찍을 수 있는 대차(별칭 `c`) — 더 실을 자재가 없어 라벨의 수량이 바뀌지 않는다. 이미 찍었거나 출고한 대차는 다시 찍을 수 있다. */
export const CART_PRINTABLE = Prisma.sql`(c.voided_at IS NULL AND ${CART_QTY} > 0 AND (${CART_SETTLED} OR c.goods_issue_id IS NOT NULL OR ${CART_PRINTED}))`;

/** 닫힌 요청의 안 나간 대차 — 집힘이 풀려 자재가 선반으로 돌아가므로 라벨도 못 쓰게 한다. */
export async function voidOpenCarts(tx: Prisma.TransactionClient, requestId: bigint, appUserId: number | null): Promise<void> {
  const carts = await tx.$queryRaw<{ picking_cart_id: bigint }[]>`
    UPDATE logistics.picking_cart c
       SET voided_at = clock_timestamp(), void_reason_code = 'REQUEST_CLOSED', updated_at = clock_timestamp(), updated_by = ${appUserId}
      FROM logistics.picking_order o
     WHERE o.picking_order_id = c.picking_order_id AND o.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND o.source_document_id = ${requestId}
       AND c.voided_at IS NULL AND c.goods_issue_id IS NULL
    RETURNING c.picking_cart_id`;
  if (carts.length > 0) await tx.picking_cart_lot.deleteMany({ where: { picking_cart_id: { in: carts.map((cart) => cart.picking_cart_id) } } });
}
