import { Prisma } from '@prisma/client';

import { StockUomTable, loadStockUomTable } from '../../core/bom';

/** 여러 W/O 의 환산표 — 환산 유효일이 공장 현지 오늘이라 날마다 하나다. */
export async function stockTablesByDay(
  db: Pick<Prisma.TransactionClient, 'item' | 'uom' | 'item_uom_conversion'>, wanted: readonly { today: string; itemIds: readonly bigint[] }[],
): Promise<Map<string, StockUomTable>> {
  const items = new Map<string, bigint[]>();
  for (const { today, itemIds } of wanted) items.set(today, [...(items.get(today) ?? []), ...itemIds]);
  return new Map(await Promise.all([...items].map(async ([today, ids]) => [today, await loadStockUomTable(db, ids, today)] as const)));
}
