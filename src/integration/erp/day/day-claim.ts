import { Prisma } from '@prisma/client';

import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { MOVE_DAY_TARGET } from '../move-day/move-day-close';
import { DAY_DOCUMENT_TARGET } from './day-document';

/**
 * 하루 묶음으로 보내는 인터페이스의 대기 메시지 가운데 실행기가 잡아도 되는 것(`im` 은 `erp-send.runner` 의 별칭).
 * - 묶음 자신. 낱개를 묶기 전 버전에서 받은 창고 이동의 하루 합산(`MOVE_DAY`). 이미 중계 행을 적은 낱개 — 묶기 전 방식으로 나간 것의 재처리와 그 취소다. 나머지 낱개는 묶는 쪽(`DayCollector`)이 가져간다.
 * - 묶음은 만든 순서대로 나간다: 중계 DB 에 못 닿아 미룬 앞 묶음이 있으면 기다린다. 실패한 묶음은 뒤를 막지 않는다.
 * - 같은 전표의 앞 회차가 아직 안 나갔으면 기다린다 — 앞 회차 행을 취소하고 고친 합계를 내야 한다.
 */
export function dayClaimable(interfaceCodes: readonly string[], now: Date): Prisma.Sql {
  return Prisma.sql`(im.interface_code <> ALL(${interfaceCodes}::varchar[]) OR im.target_type_code IN (${DAY_DOCUMENT_TARGET}, ${MOVE_DAY_TARGET})
      OR EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = im.integration_message_id))
    AND NOT (im.target_type_code = ${DAY_DOCUMENT_TARGET} AND (
      EXISTS (SELECT 1 FROM integration.integration_message p
               WHERE p.target_type_code = ${DAY_DOCUMENT_TARGET} AND p.integration_message_id < im.integration_message_id
                 AND p.status_code = ${MESSAGE_STATUS.PENDING} AND p.available_at > ${now})
      OR EXISTS (SELECT 1 FROM integration.erp_day_document d
                   JOIN integration.erp_day_document e
                     ON (e.plant_id, e.send_date, e.relay_table_name, e.document_key) = (d.plant_id, d.send_date, d.relay_table_name, d.document_key)
                    AND e.round_no < d.round_no
                   JOIN integration.integration_message p ON p.target_type_code = ${DAY_DOCUMENT_TARGET} AND p.target_id = e.erp_day_document_id
                  WHERE d.erp_day_document_id = im.target_id AND p.status_code <> ${MESSAGE_STATUS.DONE} AND p.sent_at IS NULL)))`;
}

/** 묶지 않는 것을 먼저, 묶음은 만든 순서대로 잡는다. */
export const DAY_CLAIM_ORDER = Prisma.sql`im.target_type_code = ${DAY_DOCUMENT_TARGET},
  CASE WHEN im.target_type_code = ${DAY_DOCUMENT_TARGET} THEN im.integration_message_id END`;
