import { PrismaService } from '../../prisma/prisma.service';
import { messageDocumentNos } from './message-document-no';

/** 계약 `DaySource` — 하루 묶음 송신에 든 전표 한 줄(사용자 결정 2026-12-25). */
export interface DaySource {
  sourceMessageId: number;
  documentNo: string | null;
  itemCode: string;
  itemName: string | null;
  qty: number;
  uomCode: string | null;
  isCancellation: boolean;
  occurredAt: string;
}

export async function daySources(prisma: PrismaService, dayDocumentId: bigint): Promise<DaySource[]> {
  const lines = await prisma.erp_day_document_line.findMany({
    where: { erp_day_document_id: dayDocumentId },
    include: { integration_message: true },
    orderBy: [{ integration_message: { created_at: 'asc' } }, { source_message_id: 'asc' }, { item_code: 'asc' }],
  });
  const [documentNos, items] = await Promise.all([
    messageDocumentNos(prisma, lines.map((line) => line.integration_message)),
    prisma.item.findMany({
      where: { item_code: { in: [...new Set(lines.map((line) => line.item_code))] } },
      select: { item_code: true, item_name: true, uom: { select: { uom_code: true } } },
    }),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_code, item]));
  return lines.map((line) => ({
    sourceMessageId: Number(line.source_message_id),
    documentNo: documentNos.get(line.source_message_id) ?? null,
    itemCode: line.item_code,
    itemName: itemOf.get(line.item_code)?.item_name ?? null,
    qty: line.qty.abs().toNumber(),
    uomCode: itemOf.get(line.item_code)?.uom.uom_code ?? null,
    isCancellation: line.qty.isNegative(),
    occurredAt: line.integration_message.created_at.toISOString(),
  }));
}
