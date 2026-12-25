import { Prisma } from '@prisma/client';

import type { PickingDemand } from '../picking';
import { BOM_COMPONENT_SELECT, materialRequirements } from './requirement';

/** PL13 ERP BOM 은 9단까지 내려간다(2026-11-17) — 이보다 깊으면 BOM 이 돌고 있다. */
const MAX_BOM_LEVELS = 20;
/** 재고·소요 칸이 소수 6자리다 — 더 잘게 남기면 미차감이 0 으로 저장된다. */
const QTY_SCALE = 6;
const ZERO = new Prisma.Decimal(0);

/** PL13 기본 BOM 이 있는 구성품은 그 BOM 으로 다시 풀고, 맨 끝 자재의 소요를 품목·단위마다 더한다. */
export async function leafDemands(
  tx: Prisma.TransactionClient,
  input: { plantId: bigint; bomId: bigint; qty: Prisma.Decimal },
): Promise<PickingDemand[]> {
  const found = await leafDemandsMany(tx, input.plantId, [{ key: 0, bomId: input.bomId, qty: input.qty }]);
  return found.get(0) as PickingDemand[];
}

/**
 * 뿌리 여럿을 단마다 한꺼번에 푼다 — 뿌리마다 결과는 `leafDemands` 하나씩과 같고 쿼리는 BOM 단 수만큼이다.
 * PL13 BOM 은 W/O 하나에 끝 자재가 800줄 남짓이라 W/O 마다 풀면 열린 추적 W/O 수만큼 쿼리가 늘어난다.
 */
export async function leafDemandsMany<K>(
  tx: Prisma.TransactionClient,
  plantId: bigint,
  roots: readonly { key: K; bomId: bigint; qty: Prisma.Decimal }[],
): Promise<Map<K, PickingDemand[]>> {
  return (await explodeBoms(tx, plantId, roots)).leaves;
}

/**
 * `leafDemandsMany` 에 «지나온 BOM» 을 더해 준다 — 전개는 소요량 0 인 줄을 버리므로, 그 줄까지 보여야 하는 조회
 * (자재별 재고 목록의 「필요 없음」)가 지나온 BOM 에서 다시 찾는다.
 */
export async function explodeBoms<K>(
  tx: Prisma.TransactionClient,
  plantId: bigint,
  roots: readonly { key: K; bomId: bigint; qty: Prisma.Decimal }[],
): Promise<{ leaves: Map<K, PickingDemand[]>; bomIds: Set<bigint> }> {
  const leaves = new Map(roots.map((root) => [root.key, new Map<string, PickingDemand>()]));
  const bomIds = new Set<bigint>();
  let level = roots.map(({ key, bomId, qty }) => ({ key, bomId, qty }));
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth === MAX_BOM_LEVELS) throw new Error(`BOM 이 ${MAX_BOM_LEVELS}단을 넘는다 — 돌고 있는지 확인: bom ${roots.map((root) => root.bomId).join(',')}`);
    for (const entry of level) bomIds.add(entry.bomId);
    const boms = await tx.bom.findMany({
      where: { bom_id: { in: [...new Set(level.map((entry) => entry.bomId))] } },
      select: { bom_id: true, base_qty: true, bom_component: { select: BOM_COMPONENT_SELECT } },
    });
    const bomOf = new Map(boms.map((bom) => [bom.bom_id, bom]));
    const needs = level.flatMap(({ key, bomId, qty }) => {
      const bom = bomOf.get(bomId) as (typeof boms)[number];
      return materialRequirements(bom.bom_component, qty, bom.base_qty).map((need) => ({ key, need }));
    });
    const subs = await tx.bom.findMany({
      where: { parent_item_id: { in: [...new Set(needs.map(({ need }) => need.item_id))] }, plant_id: plantId, is_default: true },
      select: { bom_id: true, parent_item_id: true, base_uom_id: true },
    });
    const subOf = new Map(subs.map((bom) => [bom.parent_item_id, bom]));
    level = [];
    for (const { key, need } of needs) {
      const sub = subOf.get(need.item_id);
      // 단위가 다르면 환산 규칙이 없어 풀지 않는다 — 그 품목 그대로 빼러 간다.
      if (sub !== undefined && sub.base_uom_id === need.uom_id) {
        level.push({ key, bomId: sub.bom_id, qty: need.requested_qty });
        continue;
      }
      const own = leaves.get(key) as Map<string, PickingDemand>;
      const id = `${need.item_id}:${need.uom_id}`;
      const seen = own.get(id);
      own.set(id, {
        lineNo: seen?.lineNo ?? own.size + 1, itemId: need.item_id, uomId: need.uom_id, qty: (seen?.qty ?? ZERO).plus(need.requested_qty),
      });
    }
  }
  const rounded = new Map([...leaves].map(([key, own]) => [key, [...own.values()].map((demand) => ({ ...demand, qty: demand.qty.toDecimalPlaces(QTY_SCALE) }))]));
  return { leaves: rounded, bomIds };
}
