import { Prisma } from '@prisma/client';

import { regrindLimit, regrindOf } from '../bom/regrind';
import { PlannedLine, availableQty, pairKey, plannedLines, sumPlanned } from './planned-stock';

const ZERO = new Prisma.Decimal(0);

/**
 * 신재 요청 줄을 재생재로 덮을 수 있는 양(사용자 결정 2026-12-16 · 부족 계산). 피킹이 재생재로 대신 내주므로 부족 계산도
 * 출발 창고의 재생재 여유를 신재 몫으로 본다 — 요청·신재마다 상한(요청 수량 90% − 이미 집은 재생재)까지만.
 * 자재창고의 재생재는 세지 않는다 — 자동 보충이 신재만 옮긴다(재생재는 사람이 옮김).
 * 열쇠: `free` 는 pairKey(출발 창고, 신재) · `room` 은 pairKey(요청, 신재). 덮을 때마다 둘 다 줄인다.
 */
export interface RegrindCover {
  free: Map<string, Prisma.Decimal>;
  room: Map<string, Prisma.Decimal>;
}

export const noRegrind = (): RegrindCover => ({ free: new Map(), room: new Map() });

/** 이 줄의 남은 양 `rest` 가운데 재생재로 덮는 양 — 덮은 만큼 여유·상한을 줄인다. */
export function takeRegrind(cover: RegrindCover, line: Pick<PlannedLine, 'warehouseId' | 'itemId' | 'requestId'>, rest: Prisma.Decimal): Prisma.Decimal {
  const freeKey = pairKey(line.warehouseId, line.itemId);
  const roomKey = pairKey(line.requestId, line.itemId);
  const take = Prisma.Decimal.min(rest, cover.free.get(freeKey) ?? ZERO, cover.room.get(roomKey) ?? ZERO);
  if (take.lte(0)) return ZERO;
  cover.free.set(freeKey, (cover.free.get(freeKey) as Prisma.Decimal).minus(take));
  cover.room.set(roomKey, (cover.room.get(roomKey) as Prisma.Decimal).minus(take));
  return take;
}

export async function regrindCover(db: Prisma.TransactionClient, lines: readonly PlannedLine[]): Promise<RegrindCover> {
  const cover = noRegrind();
  const regrindToVirgin = await regrindOf(db, [...new Set(lines.map((line) => line.itemId))]);
  if (regrindToVirgin.size === 0) return cover;
  const virginToRegrind = new Map([...regrindToVirgin].map(([regrind, virgin]) => [virgin, regrind]));
  const mixed = lines.filter((line) => virginToRegrind.has(line.itemId));
  const warehouseIds = [...new Set(mixed.map((line) => line.warehouseId))];
  const regrinds = [...regrindToVirgin.keys()];
  const [requestLines, available, regrindPlanned] = await Promise.all([
    db.material_issue_request_line.findMany({
      where: { material_issue_request_id: { in: [...new Set(mixed.map((line) => line.requestId))] }, item_id: { in: [...virginToRegrind.keys()] } },
      select: {
        material_issue_request_id: true, item_id: true, requested_qty: true,
        picking_line: { where: { item_id: { in: regrinds }, picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true } },
      },
    }),
    availableQty(db, warehouseIds, regrinds),
    plannedLines(db, { warehouseIds, itemIds: regrinds }).then(sumPlanned),
  ]);
  const requested = new Map<string, Prisma.Decimal>();
  const picked = new Map<string, Prisma.Decimal>();
  for (const row of requestLines) {
    const key = pairKey(row.material_issue_request_id, row.item_id);
    requested.set(key, (requested.get(key) ?? ZERO).plus(row.requested_qty));
    picked.set(key, row.picking_line.reduce((sum, line) => sum.plus(line.picked_qty), picked.get(key) ?? ZERO));
  }
  for (const [key, qty] of requested) cover.room.set(key, Prisma.Decimal.max(regrindLimit(qty).minus(picked.get(key) ?? ZERO), ZERO));
  for (const warehouseId of warehouseIds) {
    for (const [regrind, virgin] of regrindToVirgin) {
      const key = pairKey(warehouseId, regrind);
      const free = (available.get(key) ?? ZERO).minus(regrindPlanned.get(key) ?? ZERO);
      if (free.gt(0)) cover.free.set(pairKey(warehouseId, virgin), free);
    }
  }
  return cover;
}
