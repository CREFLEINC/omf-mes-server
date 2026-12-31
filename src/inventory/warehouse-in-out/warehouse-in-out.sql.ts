import { Prisma } from '@prisma/client';

import { LOT_RESTRUCTURE_TYPES } from '../transaction/transaction-line-list.service';

export type InOutDirection = 'IN' | 'OUT';

/** 한 줄로 합치는 기준 — 한 번에 처리한 같은 품목. 전표로 묶지 않는다: PDA 적치와 재고 직접 등록은 LOT 마다 전표가 생긴다. */
export const GROUP_KEYS = ['occurred_at', 'transaction_type_code', 'item_id', 'uom_id', 'counterpart_type_code', 'counterpart_warehouse_id', 'cancelled'] as const;

/**
 * 한 창고에 들어오거나 나간 원장 줄(LOT 별). 방향은 `directionOf` 의 창고 범위와 같다 — 이동 중(IN_TRANSIT)은 보유로 세지 않는다.
 * 받은 줄(이동 중 → 보유)은 원장의 두 끝이 모두 받은 창고라, 보낸 창고를 출고 · 이동 전표에서 찾는다.
 * ⛔ 적치 원장도 원천 유형이 STOCK_TRANSFER 인데 원천 id 는 적치 지시다 — 이동 전표는 이동 중에서 온 줄에만 잇는다.
 * 반대 거래는 싣지 않고 원래 줄에 취소로 표시한다. 반대 거래의 영업일은 원 거래와 같다(`insertReversalHeader`).
 */
export function inOutLines(warehouseId: number, direction: InOutDirection, when: Prisma.Sql): Prisma.Sql {
  const id = BigInt(warehouseId);
  const [near, far] = direction === 'IN' ? [Prisma.raw('to'), Prisma.raw('from')] : [Prisma.raw('from'), Prisma.raw('to')];
  return Prisma.sql`
    SELECT x.*, CASE
             WHEN x.counterpart_warehouse_id IS NOT NULL THEN 'WAREHOUSE'
             WHEN x.transaction_type_code = 'GOODS_RECEIPT' AND x.receipt_type_code = 'MATERIAL' THEN 'SUPPLIER'
             WHEN x.transaction_type_code = 'GOODS_RECEIPT' AND x.receipt_type_code = 'PRODUCT' THEN 'PRODUCTION'
             WHEN x.transaction_type_code = 'GOODS_ISSUE' AND x.issue_type_code IN ('PRODUCTION', 'SHIPMENT', 'SUPPLIER_RETURN') THEN x.issue_type_code
             WHEN x.transaction_type_code = 'GOODS_ISSUE' AND x.disposal THEN 'DISPOSAL'
             WHEN x.transaction_type_code IN ('IN_PROCESS_INPUT', 'PRODUCTION_OUTPUT', 'CLOSE_FILL') THEN 'PRODUCTION'
             WHEN x.transaction_type_code IN ('MATERIAL_RETURN', 'CLOSE_PRODUCTION_LOT_RETURN') THEN 'PRODUCTION_RETURN'
             WHEN x.transaction_type_code = 'INVENTORY_ADJUSTMENT' THEN 'ADJUSTMENT'
             WHEN x.transaction_type_code = 'STOCK_DIRECT_REGISTRATION' THEN 'DIRECT_REGISTRATION'
             ELSE 'OTHER' END AS counterpart_type_code
      FROM (
        SELECT l.inventory_transaction_line_id, t.occurred_at, t.transaction_type_code, t.source_document_id,
               COALESCE(st.stock_transfer_no, t.transaction_no) AS document_no,
               l.item_id, l.uom_id, l.lot_id, l.qty, l.${near}_location_id AS location_id,
               gr.receipt_type_code, gi.issue_type_code, ar.approval_request_id IS NOT NULL AS disposal,
               COALESCE(sent.source_warehouse_id, st.from_warehouse_id, l.${far}_warehouse_id) AS counterpart_warehouse_id,
               EXISTS (SELECT 1 FROM inventory.inventory_transaction r
                        WHERE r.reversal_of_transaction_id = t.inventory_transaction_id
                          AND r.reversal_of_business_date = t.business_date AND r.business_date = t.business_date) AS cancelled
          FROM inventory.inventory_transaction t
          JOIN inventory.inventory_transaction_line l
            ON l.inventory_transaction_id = t.inventory_transaction_id AND l.business_date = t.business_date
          LEFT JOIN logistics.goods_receipt gr ON t.source_document_type_code = 'GOODS_RECEIPT' AND gr.goods_receipt_id = t.source_document_id
          LEFT JOIN logistics.goods_issue gi ON t.source_document_type_code = 'GOODS_ISSUE' AND gi.goods_issue_id = t.source_document_id
          LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id AND ar.approval_type_code = 'GOODS_ISSUE_DISPOSAL'
          LEFT JOIN logistics.shopfloor_receipt sr ON t.source_document_type_code = 'SHOPFLOOR_RECEIPT' AND sr.shopfloor_receipt_id = t.source_document_id
          LEFT JOIN logistics.goods_issue sent ON sent.goods_issue_id = sr.goods_issue_id
          LEFT JOIN logistics.stock_transfer st ON t.source_document_type_code = 'STOCK_TRANSFER'
               AND l.from_inventory_status_code = 'IN_TRANSIT' AND st.stock_transfer_id = t.source_document_id
         WHERE ${when}
           AND t.reversal_of_transaction_id IS NULL
           AND t.transaction_type_code NOT IN (${Prisma.join(LOT_RESTRUCTURE_TYPES)})
           AND l.${near}_warehouse_id = ${id} AND l.${near}_inventory_status_code <> 'IN_TRANSIT'
           AND (l.${far}_warehouse_id IS DISTINCT FROM ${id} OR l.${far}_inventory_status_code = 'IN_TRANSIT')
      ) x`;
}
