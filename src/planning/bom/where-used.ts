import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { exactStockQty, loadStockUomTable } from '../../core/bom';
import { localDate } from '../production-plan/plan-window';

/** `core/bom/leaf-demand` 와 같다 — 전개가 끝 자재 소요를 이 자리에서 반올림한다. */
const QTY_SCALE = 6;
const MAX_BOM_LEVELS = 20;
const ZERO = new Prisma.Decimal(0);

export interface WhereUsedQuery {
  plantId: number;
  componentItemId: number;
}

/** 계약 `BomWhereUsed` 와 동형. */
export interface WhereUsedView {
  itemId: number;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  itemTypeCode: string;
  unitRequiredQty: number | null;
  uomId: number;
  uomCode: string;
}

/** 품목 → (자재가 적힌 줄의 단위 → 그 품목 1개에 드는 자재 수량). 단위는 맨 아래 줄에서 정해지고 위로 올라가도 바뀌지 않는다. */
type Usage = Map<bigint, Map<bigint, Prisma.Decimal>>;

const LINE_SELECT = {
  component_item_id: true,
  required_qty: true,
  uom_id: true,
  bom: { select: { parent_item_id: true, base_qty: true, base_uom_id: true } },
} satisfies Prisma.bom_componentSelect;

/**
 * 자재를 쓰는 품목(W-01-07 · 사용자 승인 2026-12-25) — 완제품을 펼치는 전개(`leafDemandsMany`)를 거꾸로 올라간다.
 * 전개가 내려오지 않는 줄로는 올라가지 않는다: 다른 공장 BOM · 기본이 아닌 BOM · 소요량 0 인 줄 · BOM 단위가 하위 BOM 기준 단위와 다른 줄.
 * 다만 자재가 적힌 «맨 아래» 줄은 소요량이 0 이어도 싣는다 — 자재별 재고 목록이 그 자재를 「필요 없음」으로 보이기 때문이다.
 */
export async function whereUsed(db: Prisma.TransactionClient, query: WhereUsedQuery): Promise<{ items: WhereUsedView[] }> {
  const plantId = BigInt(query.plantId);
  const componentItemId = BigInt(query.componentItemId);
  const [plant, component] = await Promise.all([
    db.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } }),
    db.item.findUnique({ where: { item_id: componentItemId }, select: { base_uom_id: true, uom: { select: { uom_code: true } } } }),
  ]);
  if (plant === null) throw invalid('plantId', '없는 공장입니다.');
  if (component === null) throw invalid('componentItemId', '없는 품목입니다.');

  const usage = await climb(db, plantId, componentItemId);
  const [items, table] = await Promise.all([
    db.item.findMany({
      where: { item_id: { in: [...usage.keys()] } },
      select: { item_id: true, item_code: true, item_name: true, erp_spec: true, item_type_code: true },
      orderBy: [{ item_code: 'asc' }, { item_id: 'asc' }],
    }),
    loadStockUomTable(db, [componentItemId], localDate(new Date(), plant.timezone_code)),
  ]);
  const unitQty = (byUom: Map<bigint, Prisma.Decimal>): number | null => {
    let sum: Prisma.Decimal | null = ZERO;
    for (const [uomId, qty] of byUom) {
      const rounded = qty.toDecimalPlaces(QTY_SCALE);
      // 0 은 어느 단위로도 0 이다 — 환산이 없다고 「셀 수 없음」으로 만들지 않는다.
      const stock = rounded.isZero() ? ZERO : exactStockQty(table, componentItemId, uomId, rounded);
      sum = sum === null || stock === null ? null : sum.plus(stock);
    }
    return sum?.toNumber() ?? null;
  };
  return {
    items: items.map((item) => ({
      itemId: Number(item.item_id),
      itemCode: item.item_code,
      itemName: item.item_name,
      itemSpec: item.erp_spec,
      itemTypeCode: item.item_type_code,
      unitRequiredQty: unitQty(usage.get(item.item_id) as Map<bigint, Prisma.Decimal>),
      uomId: Number(component.base_uom_id),
      uomCode: component.uom.uom_code,
    })),
  };
}

/** 단마다 한 번씩 읽으며 위로 올라간다 — 이번 단에서 새로 생긴 몫만 다음 단으로 넘겨, 여러 경로로 닿는 품목이 경로마다 한 번씩 더해진다. */
async function climb(db: Prisma.TransactionClient, plantId: bigint, componentItemId: bigint): Promise<Usage> {
  const usage: Usage = new Map();
  const baseUomOf = new Map<bigint, bigint>();
  const inPlant = { plant_id: plantId, is_default: true };
  const add = (into: Usage, itemId: bigint, uomId: bigint, qty: Prisma.Decimal): void => {
    const byUom = into.get(itemId) ?? new Map<bigint, Prisma.Decimal>();
    into.set(itemId, byUom.set(uomId, (byUom.get(uomId) ?? ZERO).plus(qty)));
  };

  let level: Usage = new Map();
  for (const line of await db.bom_component.findMany({ where: { component_item_id: componentItemId, bom: inPlant }, select: LINE_SELECT })) {
    baseUomOf.set(line.bom.parent_item_id, line.bom.base_uom_id);
    add(level, line.bom.parent_item_id, line.uom_id, line.required_qty.dividedBy(line.bom.base_qty));
  }
  for (let depth = 0; level.size > 0; depth += 1) {
    if (depth === MAX_BOM_LEVELS) throw new Error(`BOM 이 ${MAX_BOM_LEVELS}단을 넘는다 — 돌고 있는지 확인: item ${componentItemId}`);
    for (const [itemId, byUom] of level) for (const [uomId, qty] of byUom) add(usage, itemId, uomId, qty);
    const lines = await db.bom_component.findMany({
      where: { component_item_id: { in: [...level.keys()] }, required_qty: { not: 0 }, bom: inPlant },
      select: LINE_SELECT,
    });
    const next: Usage = new Map();
    for (const line of lines) {
      if (line.uom_id !== baseUomOf.get(line.component_item_id)) continue;
      baseUomOf.set(line.bom.parent_item_id, line.bom.base_uom_id);
      const ratio = line.required_qty.dividedBy(line.bom.base_qty);
      for (const [uomId, qty] of level.get(line.component_item_id) as Map<bigint, Prisma.Decimal>) add(next, line.bom.parent_item_id, uomId, qty.times(ratio));
    }
    level = next;
  }
  return usage;
}

function invalid(field: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field, code: ERROR_CODE.INVALID, message }]);
}
