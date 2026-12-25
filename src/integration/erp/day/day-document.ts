import { Prisma } from '@prisma/client';

import { outboxMessageKey } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundMessage } from '../outbound-builder';
import { OutboundRows, RelayValues, RowDraft } from '../outbound-rows';
import { DayTable, dayTableNamed } from './day-tables';

/** 하루 묶음 송신 메시지의 대상 — `erp_day_document` 한 장(사용자 결정 2026-12-25). */
export const DAY_DOCUMENT_TARGET = 'ERP_DAY_DOCUMENT';

/** 하루 묶음 한 장의 ERP 전표번호 — 생산입고에는 전표번호 칸이 없다. */
export const dayDocumentNo = (dayDocumentId: bigint): string => `DD${dayDocumentId}`;

export const dayMessageKey = (interfaceCode: string, dayDocumentId: bigint): string =>
  outboxMessageKey(interfaceCode, `${DAY_DOCUMENT_TARGET}:${dayDocumentId}`);

const ZERO = new Prisma.Decimal(0);

/**
 * 하루 묶음 한 장을 중계 표 행으로(사용자 결정 2026-12-25) — 품목마다 한 행. 이 회차에 늘어난 품목은 늘어난 양만 새 행으로 더한다.
 * 줄어든 품목은 앞 회차 행을 취소 행(C)으로 지우고 이 회차까지의 합계를 다시 보낸다(0 이면 취소만).
 * 앞 회차가 아직 안 나갔으면 실행기가 이 회차를 잡지 않는다(`day-claim.ts`).
 */
export async function dayDocumentRows(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  const document = await prisma.erp_day_document.findUniqueOrThrow({ where: { erp_day_document_id: message.targetId } });
  const rounds = await prisma.erp_day_document.findMany({
    where: {
      plant_id: document.plant_id, send_date: document.send_date, relay_table_name: document.relay_table_name,
      document_key: document.document_key, round_no: { lte: document.round_no },
    },
    select: { erp_day_document_id: true, erp_day_document_line: { select: { item_code: true, qty: true } } },
    orderBy: { round_no: 'asc' },
  });
  const day = dayTableNamed(document.relay_table_name);
  const changed = sumByItem(rounds.filter((round) => round.erp_day_document_id === document.erp_day_document_id));
  const totals = sumByItem(rounds);
  const reduced = new Set([...changed].flatMap(([itemCode, qty]) => (qty.isNegative() && !qty.isZero() ? [itemCode] : [])));

  const cancels: RowDraft[] = [];
  if (reduced.size > 0) {
    const earlier = rounds.filter((round) => round.erp_day_document_id !== document.erp_day_document_id);
    const keys = earlier.map((round) => dayMessageKey(message.interfaceCode, round.erp_day_document_id));
    for (const row of await new OutboundRows(prisma).cancellableBy(message.id, keys)) {
      if (day.itemColumn === null || reduced.has(String(row.values[day.itemColumn]))) cancels.push({ table: day.table, values: row.values, cancels: row });
    }
  }
  const created = [...changed.keys()].sort().flatMap((itemCode): RowDraft[] => {
    const total = totals.get(itemCode) ?? ZERO;
    if (total.isNegative()) throw new Error(`하루 묶음 ${document.erp_day_document_id} 의 품목 ${itemCode} 합계가 음수다(${total.toFixed()})`);
    const qty = reduced.has(itemCode) ? total : changed.get(itemCode) ?? ZERO;
    return qty.isZero() ? [] : [{ table: day.table, values: rowValues(day, document, itemCode, qty) }];
  });
  return [...cancels, ...created];
}

/** 묶음 한 장의 값에 품목과 수량을 채운 중계 행. */
export function rowValues(
  day: DayTable, document: { erp_day_document_id: bigint; document_values: Prisma.JsonValue }, itemCode: string, qty: Prisma.Decimal,
): RelayValues {
  return {
    ...(document.document_values as RelayValues),
    ...(day.documentNoColumn === null ? {} : { [day.documentNoColumn]: dayDocumentNo(document.erp_day_document_id) }),
    ...(day.itemColumn === null ? {} : { [day.itemColumn]: itemCode }),
    ...Object.fromEntries(day.qtyColumns.map((column) => [column, qty.toFixed()])),
  };
}

function sumByItem(rounds: readonly { erp_day_document_line: { item_code: string; qty: Prisma.Decimal }[] }[]): Map<string, Prisma.Decimal> {
  const sums = new Map<string, Prisma.Decimal>();
  for (const { item_code: itemCode, qty } of rounds.flatMap((round) => round.erp_day_document_line)) {
    sums.set(itemCode, (sums.get(itemCode) ?? ZERO).plus(qty));
  }
  return sums;
}
