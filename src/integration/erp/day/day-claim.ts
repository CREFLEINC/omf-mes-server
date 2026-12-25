import { Prisma } from '@prisma/client';

import { IF_SHIPMENT_PGI } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { MOVE_DAY_TARGET } from '../move-day/move-day-close';
import { DAY_DOCUMENT_TARGET } from './day-document';
import { plantDays } from './plant-days';

/** 앞서 나가야 할 묶음(`p`)이 아직 못 나갔다 — 중계 DB 에 못 닿아 미뤘거나 보내던 실행기가 죽었다. 차례를 기다리는 대기는 넣지 않는다. */
const stuckDocument = (now: Date) => Prisma.sql`p.target_type_code = ${DAY_DOCUMENT_TARGET} AND p.sent_at IS NULL
  AND (p.status_code = ${MESSAGE_STATUS.PROCESSING} OR (p.status_code = ${MESSAGE_STATUS.PENDING} AND p.available_at > ${now}))`;

/**
 * 하루 묶음으로 보내는 인터페이스의 대기 메시지 가운데 실행기가 잡아도 되는 것(`im` 은 `erp-send.runner` 의 별칭).
 * - 묶음 자신. 낱개를 묶기 전 버전에서 받은 창고 이동의 하루 합산(`MOVE_DAY`). 이미 중계 행을 적은 낱개 — 묶기 전 방식으로 나간 것의 재처리와 그 취소다. 나머지 낱개는 묶는 쪽(`DayCollector`)이 가져간다.
 * - 묶음은 만든 순서대로 나간다: 못 나간 앞 묶음이 있으면 기다린다. 실패한 묶음은 뒤를 막지 않는다.
 * - 같은 전표의 앞 회차가 아직 안 나갔으면 기다린다 — 앞 회차 행을 취소하고 고친 합계를 내야 한다.
 */
export function dayClaimable(interfaceCodes: readonly string[], now: Date): Prisma.Sql {
  return Prisma.sql`(im.interface_code <> ALL(${interfaceCodes}::varchar[]) OR im.target_type_code IN (${DAY_DOCUMENT_TARGET}, ${MOVE_DAY_TARGET})
      OR EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = im.integration_message_id))
    AND NOT (im.target_type_code = ${DAY_DOCUMENT_TARGET} AND (
      EXISTS (SELECT 1 FROM integration.integration_message p WHERE ${stuckDocument(now)} AND p.integration_message_id < im.integration_message_id)
      OR EXISTS (SELECT 1 FROM integration.erp_day_document d
                   JOIN integration.erp_day_document e
                     ON (e.plant_id, e.send_date, e.relay_table_name, e.document_key) = (d.plant_id, d.send_date, d.relay_table_name, d.document_key)
                    AND e.round_no < d.round_no
                   JOIN integration.integration_message p ON p.target_type_code = ${DAY_DOCUMENT_TARGET} AND p.target_id = e.erp_day_document_id
                  WHERE d.erp_day_document_id = im.target_id AND p.status_code <> ${MESSAGE_STATUS.DONE} AND p.sent_at IS NULL)))`;
}

/**
 * 출하는 합치지 않고, 그 공장의 하루가 닫힌 뒤 묶음을 모두 내보내고 맨 끝에 보낸다(사용자 결정 2026-12-25) — 그날 만든 제품의 생산입고가
 * 먼저 ERP 에 들어간다. 여러 공장에 걸친 출하는 모두 닫힌 뒤다. 이미 중계 행을 적은 것(재처리)은 바로 잡는다.
 * `collected` 가 거짓이면 이번 회차에 묶지 못한 것이다 — 묶음보다 먼저 나가지 않게 기다린다.
 */
export async function shipmentClaimable(prisma: PrismaService, now: Date, collected: boolean): Promise<Prisma.Sql> {
  const days = [...(await plantDays(prisma, now)).values()];
  return Prisma.sql`(im.interface_code <> ${IF_SHIPMENT_PGI}
    OR EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = im.integration_message_id)
    OR (${collected} AND NOT EXISTS (SELECT 1 FROM integration.integration_message p WHERE ${stuckDocument(now)})
      AND im.created_at < COALESCE((
        SELECT min(day.due_before)
          FROM unnest(${days.map((day) => day.plantId)}::bigint[], ${days.map((day) => day.dueBefore)}::timestamptz[]) AS day(plant_id, due_before)
         WHERE day.plant_id IN (
           SELECT COALESCE(issued.plant_id, shipped.plant_id, r.fulfillment_plant_id)
             FROM logistics.shipment s
             JOIN logistics.shipment_request r ON r.shipment_request_id = s.shipment_request_id
             LEFT JOIN mdm.warehouse shipped ON shipped.warehouse_id = s.warehouse_id
             LEFT JOIN logistics.shipment_line l ON l.shipment_id = s.shipment_id
             LEFT JOIN logistics.goods_issue_line il ON il.goods_issue_line_id = l.goods_issue_line_id
             LEFT JOIN logistics.goods_issue i ON i.goods_issue_id = il.goods_issue_id
             LEFT JOIN mdm.warehouse issued ON issued.warehouse_id = i.source_warehouse_id
            WHERE s.shipment_id = im.target_id)), ${now}::timestamptz)))`;
}

/** 묶지 않는 것을 먼저, 묶음은 만든 순서대로, 출하는 맨 끝에 잡는다. */
export const DAY_CLAIM_ORDER = Prisma.sql`im.interface_code = ${IF_SHIPMENT_PGI}, im.target_type_code = ${DAY_DOCUMENT_TARGET},
  CASE WHEN im.target_type_code = ${DAY_DOCUMENT_TARGET} THEN im.integration_message_id END`;
