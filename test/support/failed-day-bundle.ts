import { randomUUID } from 'node:crypto';

import { DAY_DOCUMENT_TARGET, dayMessageKey } from '../../src/integration/erp/day/day-document';
import { OTHER_ISSUE } from '../../src/integration/erp/rcv-tables';
import { PrismaService } from '../../src/prisma/prisma.service';

/** 낱개 송신이 든 하루 묶음을 ERP 가 거절한 상태로 만든다. 돌려주는 함수가 그 묶음을 지운다. */
export async function failedDayBundle(prisma: PrismaService, sourceMessageId: bigint, error: string): Promise<() => Promise<void>> {
  const source = await prisma.integration_message.findUniqueOrThrow({ where: { integration_message_id: sourceMessageId } });
  const plant = await prisma.plant.findFirstOrThrow({ select: { plant_id: true } });
  const { erp_day_document_id: id } = await prisma.erp_day_document.create({
    data: {
      plant_id: plant.plant_id, send_date: new Date('2026-11-05'), relay_table_name: OTHER_ISSUE.name, document_key: randomUUID(), document_values: {}, round_no: 1,
      erp_day_document_line: { create: { source_message_id: sourceMessageId, item_code: 'A', qty: 1 } },
    },
  });
  await prisma.integration_message.create({
    data: {
      message_key: dayMessageKey(source.interface_code, id), interface_code: source.interface_code, direction_code: 'OUTBOUND', target_type_code: DAY_DOCUMENT_TARGET,
      target_id: id, payload: {}, status_code: 'FAILED', last_error_message: error,
    },
  });
  return async () => {
    await prisma.integration_message.deleteMany({ where: { target_type_code: DAY_DOCUMENT_TARGET, target_id: id } });
    await prisma.erp_day_document_line.deleteMany({ where: { erp_day_document_id: id } });
    await prisma.erp_day_document.delete({ where: { erp_day_document_id: id } });
  };
}
