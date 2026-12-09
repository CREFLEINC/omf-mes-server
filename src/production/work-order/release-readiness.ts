import { Prisma } from '@prisma/client';

import { lineReadiness } from '../../core/material-issue/readiness';

/** 배포 응답 `materialReadiness` 의 한 줄 — 품목마다 하나. */
export interface ReadinessItem {
  itemId: number;
  itemCode: string;
  itemName: string;
  qty: number;
  uomCode: string;
}

export interface MaterialReadiness {
  toReplenish: ReadinessItem[];
  unavailable: ReadinessItem[];
  semiFinishedPending: ReadinessItem[];
  readyByDate: string;
  readyByPassed: boolean;
}

const ZERO = new Prisma.Decimal(0);

/**
 * 배포가 만든 생산 창고 요청의 준비 상태 요약(사용자 결정 2026-12-09) — 줄 준비 상태(`lineReadiness`)를 품목으로 모은다.
 * 채울 것 = 들어오는 중 + 자재창고에서 채울 수 있는 양 · 없음 = 자재창고에도 없는 양. 반제품·제품은 재공·제품창고로 덮지 못한 양이다.
 */
export async function materialReadiness(
  tx: Prisma.TransactionClient,
  input: {
    plantId: bigint;
    requestIds: bigint[];
    uomOf: ReadonlyMap<bigint, bigint>;
    pending: ReadonlyMap<bigint, Prisma.Decimal>;
    readyByDate: string;
    readyByPassed: boolean;
  },
): Promise<MaterialReadiness> {
  const requests = new Set(input.requestIds);
  const toReplenish = new Map<bigint, Prisma.Decimal>();
  const unavailable = new Map<bigint, Prisma.Decimal>();
  const add = (map: Map<bigint, Prisma.Decimal>, itemId: bigint, qty: Prisma.Decimal) => {
    if (qty.gt(0)) map.set(itemId, (map.get(itemId) ?? ZERO).plus(qty));
  };
  for (const line of (await lineReadiness(tx, { plantId: input.plantId })).values()) {
    if (!requests.has(line.requestId)) continue;
    add(toReplenish, line.itemId, line.incomingQty.plus(line.fillableQty));
    add(unavailable, line.itemId, line.unavailableQty);
  }
  const itemIds = [...new Set([...toReplenish.keys(), ...unavailable.keys(), ...input.pending.keys()])];
  const uomIds = [...new Set(itemIds.map((itemId) => input.uomOf.get(itemId) as bigint))];
  const [items, uoms] = await Promise.all([
    tx.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, item_code: true, item_name: true } }),
    tx.uom.findMany({ where: { uom_id: { in: uomIds } }, select: { uom_id: true, uom_code: true } }),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  const uomCode = new Map(uoms.map((uom) => [uom.uom_id, uom.uom_code]));
  const rows = (map: ReadonlyMap<bigint, Prisma.Decimal>): ReadinessItem[] =>
    [...map]
      .filter(([, qty]) => qty.gt(0))
      .map(([itemId, qty]) => {
        const item = itemOf.get(itemId);
        return {
          itemId: Number(itemId),
          itemCode: item?.item_code ?? '',
          itemName: item?.item_name ?? '',
          qty: qty.toNumber(),
          uomCode: uomCode.get(input.uomOf.get(itemId) as bigint) ?? '',
        };
      })
      .sort((a, b) => a.itemCode.localeCompare(b.itemCode));
  return {
    toReplenish: rows(toReplenish),
    unavailable: rows(unavailable),
    semiFinishedPending: rows(input.pending),
    readyByDate: input.readyByDate,
    readyByPassed: input.readyByPassed,
  };
}
