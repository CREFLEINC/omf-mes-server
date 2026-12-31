import { Prisma } from '@prisma/client';

/** 대차 라벨의 발행 대상 유형 — `app.document_issue_log.target_type_code`. */
export const PICKING_CART_TARGET = 'PICKING_CART';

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
