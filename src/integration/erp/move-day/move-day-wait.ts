import { Prisma } from '@prisma/client';

import { CONSUMPTION_SEND_TARGET, STOCK_SEND_TARGET } from '../../../core/inventory-posting/erp-stock-send';
import { IF_OTHER_ISSUE } from '../../../core/outbox';
import { SHORTAGE_SEND_TARGET } from '../send/tracking-shortage.send';

/**
 * 하루 합산으로 들어올 양 가운데 아직 ERP 로 안 나간 받은 줄 — 창고 · 품목. 묶지 않았거나, 묶은 장이 아직 안 나갔다.
 * 받은 줄은 `move-day-close.ts` 와 같다(이동 중 출고의 수령 · 하루 합산 재고 이동의 도착).
 */
const UNSENT_INBOUND = Prisma.sql`
  SELECT l.to_warehouse_id AS warehouse_id, l.item_id, l.inventory_transaction_line_id AS line_id, l.created_at AS received_at
    FROM logistics.shopfloor_receipt_line srl
    JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = srl.inventory_transaction_line_id
  UNION ALL
  SELECT l.to_warehouse_id, l.item_id, l.inventory_transaction_line_id, l.created_at
    FROM logistics.stock_transfer_line stl
    JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id AND st.erp_move_daily
    JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = stl.receipt_transaction_line_id`;

/** 그 소모(`im`)보다 먼저 받았고 아직 안 나갔다 — 뒤에 받은 줄까지 세면 새벽마다 받는 공장에서는 묶을 때마다 새 줄이 남아 소모가 끝없이 밀린다. */
const RECEIVED_BEFORE_NOT_SENT = Prisma.sql`x.received_at <= im.created_at AND NOT EXISTS (
  SELECT 1 FROM integration.erp_move_day_line dl
    JOIN integration.integration_message mm ON mm.target_type_code = 'MOVE_DAY' AND mm.target_id = dl.erp_move_day_id
   WHERE dl.inventory_transaction_line_id = x.line_id AND (mm.sent_at IS NOT NULL OR mm.status_code = 'DONE'))`;

/**
 * 실행기가 잡지 않고 기다릴 기타출고(사용자 결정 2026-12-21) — 그 창고 · 품목으로 먼저 받은 줄의 하루 합산이 아직 안 나갔다.
 * 같은 날 받은 자재를 그날 쓰면 ERP 에 이동보다 소모가 먼저 들어가므로, 소모를 이동 합산 뒤로 미룬다 — 받은 날이 닫힐 때까지다.
 * - 원장 거래(백플러시 소모 · 마감 채움 · 재고조정 감소 등): 그 거래가 뺀 창고 · 품목
 * - W/O 최종 마감 소모: 그 W/O 피킹 출고가 나간 창고 · 품목
 * - flowtrack 자재 차감에서 못 뺀 몫: 그 차감 창고 · 품목
 * `im` 은 `erp-send.runner` 의 대기 메시지 별칭이다.
 */
export const WAITS_FOR_MOVE_DAY = Prisma.sql`(im.interface_code = ${IF_OTHER_ISSUE} AND (
  (im.target_type_code = ${STOCK_SEND_TARGET} AND EXISTS (
    SELECT 1 FROM inventory.inventory_transaction_line o
      JOIN (${UNSENT_INBOUND}) x ON x.warehouse_id = o.from_warehouse_id AND x.item_id = o.item_id
     WHERE o.inventory_transaction_id = im.target_id AND o.business_date = (im.payload->>'businessDate')::date AND ${RECEIVED_BEFORE_NOT_SENT}))
  OR (im.target_type_code = ${CONSUMPTION_SEND_TARGET} AND EXISTS (
    SELECT 1 FROM logistics.material_issue_request mir
      JOIN logistics.picking_order po ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = mir.material_issue_request_id
      JOIN logistics.goods_issue gi ON gi.source_document_type_code = 'PICKING_ORDER' AND gi.source_document_id = po.picking_order_id
      JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
      JOIN (${UNSENT_INBOUND}) x ON x.warehouse_id = gi.source_warehouse_id AND x.item_id = gil.item_id
     WHERE mir.work_order_id = im.target_id AND ${RECEIVED_BEFORE_NOT_SENT}))
  OR (im.target_type_code = ${SHORTAGE_SEND_TARGET} AND EXISTS (
    SELECT 1 FROM integration.tracking_transmission_shortage s
      JOIN (${UNSENT_INBOUND}) x ON x.warehouse_id = s.warehouse_id AND x.item_id = s.item_id
     WHERE s.tracking_transmission_id = im.target_id AND ${RECEIVED_BEFORE_NOT_SENT}))))`;
