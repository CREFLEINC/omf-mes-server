import { Prisma } from '@prisma/client';

import { REGRIND_MAX_PCT, explodeBoms, loadStockUomTable, regrindLimit, regrindOf, toStockUom } from '../../core/bom';

const ZERO = new Prisma.Decimal(0);
/** 1대 소요량은 올리지 않는다 — 재고 단위 자릿수(KG 3자리)로 올리면 0.35 g 이 1 g 이 된다. */
const UNIT_QTY_SCALE = 9;

/** 완제품 기준으로 본 자재 하나의 소요 — 재고 단위. 단위를 바꿀 수 없으면 두 수량이 `null` 이다. */
export interface MaterialNeed {
  unitQty: Prisma.Decimal | null;
  requiredQty: Prisma.Decimal | null;
  /** 이 자재를 대신할 수 있는 재생재. 재생재가 그 BOM 의 자재이기도 하면 짝으로 보지 않는다. */
  regrindItemId: bigint | null;
}

/** 계약 `MaterialStock` 의 완제품 기준 다섯 칸. */
export interface Requirement {
  unitRequiredQty: number | null;
  requiredQty: number | null;
  regrindQty: number | null;
  shortageQty: number | null;
  producibleQty: number | null;
}

export const NO_REQUIREMENT: Requirement = { unitRequiredQty: null, requiredQty: null, regrindQty: null, shortageQty: null, producibleQty: null };

/**
 * 완제품을 맨 끝 자재까지 펼친 소요(사용자 결정 2026-12-25 — 두 공장 모두 끝까지). 그 공장에 기본 BOM 이 없으면 `null`.
 * 소요량 0 인 줄의 구성품도 수량 0 으로 싣는다(「필요 없음」 · 사용자 결정 2026-12-25) — 그 품목에서 멈추고 아래로 펼치지 않는다.
 */
export async function materialNeeds(
  db: Prisma.TransactionClient,
  input: { plantId: bigint; finishedItemId: bigint; productionQty: Prisma.Decimal; today: string },
): Promise<Map<bigint, MaterialNeed> | null> {
  const bom = await db.bom.findFirst({
    where: { parent_item_id: input.finishedItemId, plant_id: input.plantId, is_default: true },
    select: { bom_id: true },
  });
  if (bom === null) return null;
  // 1대분을 따로 편다 — 전체 소요를 수량으로 나누면 끝수가 생긴다.
  const { leaves, bomIds } = await explodeBoms(db, input.plantId, [
    { key: 'unit', bomId: bom.bom_id, qty: new Prisma.Decimal(1) },
    { key: 'total', bomId: bom.bom_id, qty: input.productionQty },
  ]);
  const unit = leaves.get('unit') ?? [];
  const total = leaves.get('total') ?? [];
  // 0 줄의 구성품이라도 다른 줄에서 펼쳐진 반제품이면 줄로 세우지 않는다 — 그 자재들이 이미 줄로 서 있다.
  const unused = await db.bom_component.findMany({
    where: { bom_id: { in: [...bomIds] }, required_qty: 0, item: { bom: { none: { bom_id: { in: [...bomIds] } } } } },
    select: { component_item_id: true },
    distinct: ['component_item_id'],
  });
  const itemIds = [...new Set([...total.map((leaf) => leaf.itemId), ...unused.map((row) => row.component_item_id)])];
  const [table, regrindToVirgin] = await Promise.all([loadStockUomTable(db, itemIds, input.today), regrindOf(db, itemIds)]);

  const needs = new Map<bigint, MaterialNeed>(itemIds.map((itemId) => [itemId, { unitQty: ZERO, requiredQty: ZERO, regrindItemId: null }]));
  const add = (itemId: bigint, field: 'unitQty' | 'requiredQty', qty: Prisma.Decimal | null): void => {
    const need = needs.get(itemId) as MaterialNeed;
    const before = need[field];
    need[field] = before === null || qty === null ? null : before.plus(qty);
  };
  for (const leaf of unit) {
    const { source, rate } = toStockUom(table, leaf.itemId, leaf.uomId, leaf.qty);
    add(leaf.itemId, 'unitQty', source === null ? leaf.qty : rate === null ? null : leaf.qty.dividedBy(rate).toDecimalPlaces(UNIT_QTY_SCALE));
  }
  for (const leaf of total) add(leaf.itemId, 'requiredQty', toStockUom(table, leaf.itemId, leaf.uomId, leaf.qty).stockQty);
  for (const [regrindId, virginId] of regrindToVirgin) {
    if (!needs.has(regrindId)) (needs.get(virginId) as MaterialNeed).regrindItemId = regrindId;
  }
  return needs;
}

/**
 * 부족과 생산 가능 대수. 재생재는 신재 필요량의 90% 까지만 대신한다(사용자 결정 2026-12-16 · 2026-12-25) —
 * 그래서 신재는 1대마다 소요량의 10% 가 꼭 있어야 하고, 재생재가 아무리 많아도 생산 가능 대수는 거기서 막힌다.
 * `regrindAvailable` 은 짝이 없으면 `null`.
 */
export function requirementOf(need: MaterialNeed, available: Prisma.Decimal, regrindAvailable: Prisma.Decimal | null): Requirement {
  const { unitQty, requiredQty } = need;
  if (unitQty === null || requiredQty === null) return NO_REQUIREMENT;
  if (requiredQty.isZero()) return { unitRequiredQty: 0, requiredQty: 0, regrindQty: 0, shortageQty: 0, producibleQty: null };
  const usable = Prisma.Decimal.max(available, ZERO);
  const regrind = regrindAvailable === null ? null : Prisma.Decimal.max(regrindAvailable, ZERO);
  const regrindQty = regrind === null ? ZERO : Prisma.Decimal.min(regrind, regrindLimit(requiredQty));
  return {
    unitRequiredQty: unitQty.toNumber(),
    requiredQty: requiredQty.toNumber(),
    regrindQty: regrindQty.toNumber(),
    shortageQty: Prisma.Decimal.max(requiredQty.minus(available).minus(regrindQty), ZERO).toNumber(),
    producibleQty: unitQty.isZero() ? null : producible(unitQty, usable, regrind).toNumber(),
  };
}

function producible(unitQty: Prisma.Decimal, usable: Prisma.Decimal, regrind: Prisma.Decimal | null): Prisma.Decimal {
  if (regrind === null) return usable.dividedBy(unitQty).floor();
  const virginShare = unitQty.times(100 - REGRIND_MAX_PCT).dividedBy(100);
  return Prisma.Decimal.min(usable.plus(regrind).dividedBy(unitQty), usable.dividedBy(virginShare)).floor();
}
