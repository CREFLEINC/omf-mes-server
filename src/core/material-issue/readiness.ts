import { Prisma } from '@prisma/client';

import { issueWorkDate } from '../calendar/issue-work-date';
import { weeklyWorkingDays } from '../../app/policy/working-days';
import { localDate } from '../../planning/production-plan/plan-window';
import { PlannedLine, availableQty, pairKey, plannedLines, sumPlanned } from './planned-stock';
import { PRODUCTION_WAREHOUSE } from './production-warehouse';
import { RegrindCover, noRegrind, regrindCover, takeRegrind } from './regrind-cover';
import { replenishmentStock } from './replenishment-stock';

/**
 * 생산 창고에서 나가는 요청 줄의 준비 상태(W/O 배포 자재 부족 개편 · 사용자 결정 2026-12-09). 저장하지 않는다.
 *
 * 요청은 소요 전량이라 「예정 > 가용」은 부족이 아니라 아직 안 온 양이다. 출고 작업일이 이른 줄부터 차례로
 * 생산 창고 가용 → 그 창고의 재생재(신재 줄 · 요청 수량 90% 까지 · `regrind-cover`) → 들어오는 중(창고 보충) → 자재창고 여유(공장 안 모든 자재창고 · 공장·품목마다 한 몫) 순으로 덮고,
 * 남은 양은 자재창고에도 없는 양이다. 부족 = 자재창고에도 없는 양 + 채울 날(출고 작업일 직전 근무일 = 생산일 D-2)이
 * 지났으면 아직 안 온 양(들어오는 중 + 자재창고 몫).
 */

const ZERO = new Prisma.Decimal(0);
const MATERIAL_WAREHOUSE = 'MATERIAL';

export interface ReadinessLine extends PlannedLine {
  plantId: bigint;
  /** 채울 날이 지났다. */
  late: boolean;
}

export interface LineReadiness {
  requestId: bigint;
  itemId: bigint;
  incomingQty: Prisma.Decimal;
  fillableQty: Prisma.Decimal;
  unavailableQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
}

interface Residual {
  line: ReadinessLine;
  incoming: Prisma.Decimal;
  rest: Prisma.Decimal;
}

const earliestFirst = (a: PlannedLine, b: PlannedLine): number =>
  (a.issueWorkDate?.getTime() ?? 0) - (b.issueWorkDate?.getTime() ?? 0) ||
  (a.requestLineId < b.requestLineId ? -1 : a.requestLineId > b.requestLineId ? 1 : 0);

/** 계산만 — 값은 쌍·공장품목 열쇠로 받는다. */
export function allocateReadiness(
  lines: readonly ReadinessLine[],
  stock: { available: ReadonlyMap<string, Prisma.Decimal>; incoming: ReadonlyMap<string, Prisma.Decimal>; material: ReadonlyMap<string, Prisma.Decimal> },
  regrind: RegrindCover = noRegrind(),
): Map<bigint, LineReadiness> {
  const residuals: Residual[] = [];
  const byPair = new Map<string, ReadinessLine[]>();
  for (const line of lines) byPair.set(pairKey(line.warehouseId, line.itemId), [...(byPair.get(pairKey(line.warehouseId, line.itemId)) ?? []), line]);
  for (const [key, pairLines] of byPair) {
    let available = stock.available.get(key) ?? ZERO;
    let incoming = stock.incoming.get(key) ?? ZERO;
    for (const line of [...pairLines].sort(earliestFirst)) {
      let rest = line.plannedQty;
      const here = Prisma.Decimal.min(rest, Prisma.Decimal.max(available, ZERO));
      available = available.minus(here);
      rest = rest.minus(here);
      rest = rest.minus(takeRegrind(regrind, line, rest));
      const coming = Prisma.Decimal.min(rest, incoming);
      incoming = incoming.minus(coming);
      residuals.push({ line, incoming: coming, rest: rest.minus(coming) });
    }
  }
  const material = new Map(stock.material);
  const result = new Map<bigint, LineReadiness>();
  for (const { line, incoming, rest } of residuals.sort((a, b) => earliestFirst(a.line, b.line))) {
    const key = pairKey(line.plantId, line.itemId);
    const fillable = Prisma.Decimal.min(rest, material.get(key) ?? ZERO);
    material.set(key, (material.get(key) ?? ZERO).minus(fillable));
    const unavailable = rest.minus(fillable);
    result.set(line.requestLineId, {
      requestId: line.requestId,
      itemId: line.itemId,
      incomingQty: incoming,
      fillableQty: fillable,
      unavailableQty: unavailable,
      shortageQty: line.late ? unavailable.plus(incoming).plus(fillable) : unavailable,
    });
  }
  return result;
}

/** 생산 창고가 출발지인 활성 줄 모두(공장 하나로 좁힐 수 있다). 줄 id → 준비 상태. */
export async function lineReadiness(db: Prisma.TransactionClient, scope: { plantId?: bigint }): Promise<Map<bigint, LineReadiness>> {
  const warehouses = await db.warehouse.findMany({
    where: { warehouse_type_code: PRODUCTION_WAREHOUSE, ...(scope.plantId === undefined ? {} : { plant_id: scope.plantId }) },
    select: { warehouse_id: true, plant_id: true, plant: { select: { timezone_code: true } } },
  });
  if (warehouses.length === 0) return new Map();
  const planned = await plannedLines(db, { warehouseIds: warehouses.map((w) => w.warehouse_id) });
  if (planned.length === 0) return new Map();
  const plantOf = new Map(warehouses.map((w) => [w.warehouse_id, w.plant_id]));
  const plants = new Map<bigint, { today: string; days: 5 | 6 }>();
  for (const w of warehouses) {
    if (plants.has(w.plant_id)) continue;
    const today = localDate(new Date(), w.plant.timezone_code);
    plants.set(w.plant_id, { today, days: await weeklyWorkingDays(db, w.plant_id, today) });
  }
  const lines: ReadinessLine[] = planned.map((line) => {
    const plantId = plantOf.get(line.warehouseId) as bigint;
    return { ...line, plantId, late: isLate(plants.get(plantId) as { today: string; days: 5 | 6 }, line.issueWorkDate) };
  });
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const pairs = [...new Map(lines.map((l) => [pairKey(l.warehouseId, l.itemId), { warehouseId: l.warehouseId, itemId: l.itemId }])).values()];
  const [stock, material, regrind] = await Promise.all([replenishmentStock(db, pairs), materialFree(db, [...plants.keys()], itemIds), regrindCover(db, lines)]);
  return allocateReadiness(lines, {
    available: new Map([...stock].map(([key, s]) => [key, s.availableQty])),
    incoming: new Map([...stock].map(([key, s]) => [key, s.inProgressQty])),
    material,
  }, regrind);
}

/** 채울 날 = 출고 작업일 직전 근무일. 그날이 오늘보다 앞이면 늦었다. 출고 작업일이 없으면 늦은 것으로 본다. */
function isLate(plant: { today: string; days: 5 | 6 }, workDate: Date | null): boolean {
  if (workDate === null) return true;
  return issueWorkDate(workDate.toISOString().slice(0, 10), plant.days, 1) < plant.today;
}

/** 공장·품목마다 자재창고(사용 중 · 불량 아님) 여유 = 가용 − 예정(0 미만은 0)의 합. 열쇠는 pairKey(공장, 품목). */
export async function materialFree(db: Prisma.TransactionClient, plantIds: bigint[], itemIds: bigint[]): Promise<Map<string, Prisma.Decimal>> {
  const warehouses = await db.warehouse.findMany({
    where: { plant_id: { in: plantIds }, warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true, is_defect: false },
    select: { warehouse_id: true, plant_id: true },
  });
  const ids = warehouses.map((w) => w.warehouse_id);
  const [available, planned] = await Promise.all([availableQty(db, ids, itemIds), plannedLines(db, { warehouseIds: ids, itemIds }).then(sumPlanned)]);
  const result = new Map<string, Prisma.Decimal>();
  for (const w of warehouses) {
    for (const itemId of itemIds) {
      const key = pairKey(w.warehouse_id, itemId);
      const free = Prisma.Decimal.max((available.get(key) ?? ZERO).minus(planned.get(key) ?? ZERO), ZERO);
      if (free.lte(0)) continue;
      const plantKey = pairKey(w.plant_id, itemId);
      result.set(plantKey, (result.get(plantKey) ?? ZERO).plus(free));
    }
  }
  return result;
}
