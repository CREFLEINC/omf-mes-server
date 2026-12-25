import { Prisma } from '@prisma/client';

import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { DAY_DOCUMENT_TARGET } from './day-document';

/** 낱개 송신이 든 하루 묶음 가운데 실패한 것의 사유. 묶음이 실패해도 낱개는 대기나 처리중으로 남아, 결과를 보이는 화면은 이것을 먼저 본다. */
export const failedDayError = (sourceMessageId: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  SELECT COALESCE(m.last_error_message, '')
    FROM integration.erp_day_document_line l
    JOIN integration.integration_message m ON m.target_type_code = ${DAY_DOCUMENT_TARGET} AND m.target_id = l.erp_day_document_id
   WHERE l.source_message_id = ${sourceMessageId} AND m.status_code = ${MESSAGE_STATUS.FAILED}
   ORDER BY m.integration_message_id DESC LIMIT 1)`;
