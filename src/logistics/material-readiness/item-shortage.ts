import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { localDate } from '../../planning/production-plan/plan-window';
import { ReadinessLine, readinessLines } from './readiness-allocation';

const ZERO = new Prisma.Decimal(0);

/** 품목 하나의 모자란 양(품목 기본 단위)과 재고가 처음 모자라는 W/O 의 도착 기한. */
export interface ItemShortage {
  shortageQty: Prisma.Decimal;
  shortageDate: string;
}

/** 계약의 두 칸 — 모자라지 않으면 0 · null. */
export interface ShortageView {
  shortageQty: number;
  shortageDate: string | null;
}

export const shortageView = (shortage: ItemShortage | undefined): ShortageView => ({
  shortageQty: shortage?.shortageQty.toNumber() ?? 0,
  shortageDate: shortage?.shortageDate ?? null,
});

/**
 * 자재 준비의 부족(생산 창고에도 없고 오는 중도 아닌 양)을 배정 순서대로 자재창고 여유(와 `received`)로 덮고 남은 양 — 모자라지 않은 품목은 없다.
 * 자재창고 여유는 품목마다 한 몫이다(줄마다 같은 값이 실려 온다) — 생산 창고가 여럿이어도 한 번만 쓴다.
 */
export function shortageByItem(
  lines: readonly Pick<ReadinessLine, 'itemId' | 'shortageQty' | 'materialWarehouseQty' | 'arrivalDueDate'>[],
  received: ReadonlyMap<bigint, Prisma.Decimal> = new Map(),
): Map<bigint, ItemShortage> {
  const left = new Map<bigint, Prisma.Decimal>();
  const result = new Map<bigint, ItemShortage>();
  for (const line of lines) {
    const pool = left.get(line.itemId) ?? line.materialWarehouseQty.plus(received.get(line.itemId) ?? ZERO);
    left.set(line.itemId, Prisma.Decimal.max(pool.minus(line.shortageQty), ZERO));
    const rest = line.shortageQty.minus(pool);
    if (rest.lte(0)) continue;
    const found = result.get(line.itemId);
    result.set(line.itemId, { shortageQty: rest.plus(found?.shortageQty ?? ZERO), shortageDate: found?.shortageDate ?? line.arrivalDueDate });
  }
  return result;
}

/**
 * 생산에 모자란 자재(사용자 결정 2026-12-25) — 배포된 W/O 기준, 공장 전체. 단말 창고로 좁히지 않는다: 보충 요청은 자재창고 재고만큼만
 * 만들어져 자재창고에 없는 자재는 요청도 없고, 추적 W/O 는 요청 줄이 없다. 창고의 출고 요청으로 세면 둘 다 0 으로 나온다.
 * `received` 는 받았지만 아직 재고가 아닌 양 — 받을 일을 고르는 목록만 준다.
 */
export async function itemShortages(
  db: Prisma.TransactionClient, plantId: bigint, itemIds: readonly bigint[], received?: ReadonlyMap<bigint, Prisma.Decimal>,
): Promise<Map<bigint, ItemShortage>> {
  if (itemIds.length === 0) return new Map();
  const { timezone_code: timezone } = await db.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
  const days = await weeklyWorkingDays(db, plantId, localDate(new Date(), timezone));
  return shortageByItem(await readinessLines(db, { plantId, timezone, days }, { itemIds: [...new Set(itemIds)] }), received);
}
