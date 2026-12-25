import { Prisma } from '@prisma/client';

import { finalConsumptionKey } from '../../core/inventory-posting';
import { IF_OTHER_ISSUE, MES_LINK_SUFFIX, OutboxService, outboxMessageKey } from '../../core/outbox';
import { CLOSE_ADJUSTMENT_DOCUMENT, CLOSE_FILL_TRANSACTION } from '../../production/work-order/close-adjustment/close-adjustment.constants';

/**
 * 연결 전 생산입고를 보낼 때 그 생산계획의 자재 소모도 함께 넣는다 — 앞 공정 W/O 의 소모까지다(생산입고는 마지막 공정만 간다).
 * 최종 마감 소모(I01)와 마감 채움(I03)은 연결 전에 보낼 ERP W/O 가 없어 행 없이 끝나 있다. 이미 보낸 것(하루 묶음에 든 것 포함)과
 * 아직 대기인 것은 두고(대기는 차례가 오면 연결된 ERP W/O 로 나간다), 최종 마감이 남은 W/O 의 소모는 최종 마감이 넣는다.
 */
export async function queueLinkedConsumption(
  tx: Prisma.TransactionClient, outbox: OutboxService, workOrderIds: readonly bigint[], actor: number,
): Promise<void> {
  const planned = await tx.work_order.findMany({
    where: { production_plan: { work_order: { some: { work_order_id: { in: [...workOrderIds] } } } } }, select: { work_order_id: true },
  });
  const ids = planned.map((row) => row.work_order_id);
  const fills = await tx.work_order_close_adjustment.findMany({
    where: { work_order_id: { in: ids }, kind_code: 'FILL', cancelled_at: null }, select: { work_order_close_adjustment_id: true },
  });
  const ledgers = await tx.inventory_transaction.findMany({
    where: {
      transaction_type_code: CLOSE_FILL_TRANSACTION, source_document_type_code: CLOSE_ADJUSTMENT_DOCUMENT,
      source_document_id: { in: fills.map((row) => row.work_order_close_adjustment_id) },
    },
    select: { inventory_transaction_id: true },
  });
  const unsent = await tx.integration_message.findMany({
    where: {
      message_key: { in: [
        ...ids.map((id) => finalConsumptionKey(id)),
        ...ledgers.map((row) => outboxMessageKey(IF_OTHER_ISSUE, String(row.inventory_transaction_id))),
      ] },
      status_code: 'DONE', erp_outbound_row: { none: {} }, erp_day_document_line: { none: {} },
    },
    orderBy: { integration_message_id: 'asc' },
  });
  for (const message of unsent) {
    await outbox.enqueue(tx, {
      interfaceCode: IF_OTHER_ISSUE, messageKey: message.message_key + MES_LINK_SUFFIX,
      targetTypeCode: message.target_type_code, targetId: message.target_id,
      payload: { ...(message.payload as Prisma.JsonObject), mesLinkBackfill: true, confirmedBy: actor },
    });
  }
}
