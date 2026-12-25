import { Prisma } from '@prisma/client';

import { MES_LINK_SUFFIX, OUTBOX_DIRECTION } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { OutboundMessage } from '../outbound-builder';
import { WAITS_FOR_LINKED_ORDER } from '../linked-order-wait';
import { RelayValues } from '../outbound-rows';
import { MOVE_DAY_TARGET } from '../move-day/move-day-close';
import { DAY_DOCUMENT_TARGET } from './day-document';
import { PlantDay } from './plant-days';

/** 묶을 차례인 낱개 송신 하나. */
export interface DaySource extends OutboundMessage {
  plantId: bigint | null;
  createdAt: Date;
}

/** 이미 묶어 보낸 낱개의 몫 — 어느 전표에 얼마가 들었나. */
export interface SentShare {
  plantId: bigint;
  sendDate: string;
  tableName: string;
  documentKey: string;
  documentValues: RelayValues;
  itemCode: string;
  qty: Prisma.Decimal;
}

/** 어느 공장의 일인가. 계획 없는 W/O 는 공정의 공장이다. */
const SOURCE_PLANT = Prisma.sql`CASE im.target_type_code
  WHEN 'INVENTORY_TRANSACTION' THEN (
    SELECT t.plant_id FROM inventory.inventory_transaction t
     WHERE t.inventory_transaction_id = im.target_id AND t.business_date = (im.payload->>'businessDate')::date)
  WHEN 'WORK_ORDER' THEN (
    SELECT COALESCE(o.plant_id, pr.plant_id) FROM production.work_order w
      JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
      JOIN mdm.process pr ON pr.process_id = ro.process_id
      LEFT JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
      LEFT JOIN planning.production_order o ON o.production_order_id = p.production_order_id
     WHERE w.work_order_id = im.target_id)
  WHEN 'TRACKING_SHORTAGE' THEN (SELECT x.plant_id FROM integration.tracking_transmission x WHERE x.tracking_transmission_id = im.target_id)
  WHEN 'STOCK_DIRECT_REGISTRATION' THEN (
    SELECT s.plant_id FROM inventory.stock_direct_registration s WHERE s.stock_direct_registration_id = im.target_id)
END`;

/** 연결 전 실적을 뒤늦게 보내는 송신(`MES_LINK_SUFFIX`)은 처음 송신이 생긴 때로 본다 — 실적일은 마감한 날이다. */
const MADE_AT = Prisma.sql`COALESCE((SELECT o.created_at FROM integration.integration_message o
  WHERE im.message_key LIKE '%' || ${MES_LINK_SUFFIX} AND o.message_key = left(im.message_key, -length(${MES_LINK_SUFFIX}))), im.created_at)`;

/**
 * 하루가 닫힌 대기 송신 가운데 아직 묶지 않은 것 — 생긴 순서로. 이미 중계 행을 적은 낱개는 묶지 않는다(실행기가 그대로 보낸다).
 * 공장을 모르는 것은 `plantId` 가 null 이다.
 */
export async function dueSources(prisma: PrismaService, interfaceCodes: readonly string[], days: ReadonlyMap<bigint, PlantDay>): Promise<DaySource[]> {
  if (interfaceCodes.length === 0 || days.size === 0) return [];
  const latest = new Date(Math.max(...[...days.values()].map((day) => day.dueBefore.getTime())));
  const rows = await prisma.$queryRaw<
    { id: bigint; interface_code: string; target_type_code: string; target_id: bigint; payload: Prisma.JsonValue; created_at: Date; plant_id: bigint | null }[]
  >`
    SELECT im.integration_message_id AS id, im.interface_code, im.target_type_code, im.target_id, im.payload, ${MADE_AT} AS created_at, ${SOURCE_PLANT} AS plant_id
      FROM integration.integration_message im
     WHERE im.direction_code = ${OUTBOX_DIRECTION} AND im.status_code = ${MESSAGE_STATUS.PENDING} AND im.locked_by IS NULL
       AND im.interface_code = ANY(${interfaceCodes}::varchar[]) AND im.target_type_code NOT IN (${DAY_DOCUMENT_TARGET}, ${MOVE_DAY_TARGET})
       AND ${MADE_AT} < ${latest} AND NOT ${WAITS_FOR_LINKED_ORDER}
       AND NOT EXISTS (SELECT 1 FROM integration.erp_day_document_line l WHERE l.source_message_id = im.integration_message_id)
       AND NOT EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = im.integration_message_id)
     ORDER BY im.integration_message_id`;
  return rows
    .map((row) => ({
      id: row.id, interfaceCode: row.interface_code, targetTypeCode: row.target_type_code, targetId: row.target_id,
      payload: row.payload, createdAt: row.created_at, plantId: row.plant_id,
    }))
    .filter((source) => source.plantId === null || source.createdAt < (days.get(source.plantId)?.dueBefore ?? latest));
}

/** 이 송신이 재고 거래의 되돌림이면 원 거래가 묶여 나간 몫. 원 거래를 묶지 않았으면 없다 — 묶기 전에 되돌린 것은 둘 다 보내지 않는다. */
export async function sharesOfReversed(prisma: PrismaService, source: DaySource): Promise<SentShare[]> {
  if (source.targetTypeCode !== 'INVENTORY_TRANSACTION') return [];
  const rows = await prisma.$queryRaw<
    { plant_id: bigint; send_date: Date; relay_table_name: string; document_key: string; document_values: RelayValues; item_code: string; qty: Prisma.Decimal }[]
  >`
    SELECT d.plant_id, d.send_date, d.relay_table_name, d.document_key, d.document_values, l.item_code, l.qty
      FROM integration.integration_message im
      JOIN inventory.inventory_transaction t
        ON t.inventory_transaction_id = im.target_id AND t.business_date = (im.payload->>'businessDate')::date AND t.reversal_of_transaction_id IS NOT NULL
      JOIN integration.integration_message o
        ON o.message_key IN (im.interface_code || ':' || t.reversal_of_transaction_id, im.interface_code || ':' || t.reversal_of_transaction_id || ${MES_LINK_SUFFIX})
      JOIN integration.erp_day_document_line l ON l.source_message_id = o.integration_message_id
      JOIN integration.erp_day_document d ON d.erp_day_document_id = l.erp_day_document_id
     WHERE im.integration_message_id = ${source.id}`;
  return rows.map((row) => ({
    plantId: row.plant_id, sendDate: row.send_date.toISOString().slice(0, 10), tableName: row.relay_table_name, documentKey: row.document_key,
    documentValues: row.document_values, itemCode: row.item_code, qty: new Prisma.Decimal(row.qty),
  }));
}
