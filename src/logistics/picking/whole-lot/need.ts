import { Prisma } from '@prisma/client';

/**
 * 통째 지시서의 품목 단위 값(피처 021 data-model 「파생 값」) — 저장하지 않는다.
 * 집을 양 = 품목 요청 − 품목 집은 합(음수일 수 있다 — LOT 통째라 더 집는다). 출고 예정 = 피킹 0건이면 추천 줄 계획 합,
 * 아니면 집은 합(두 방식을 섞지 않는다 · FR-011). 다 집음 = 집을 양 ≤ 0, 또는 그 창고에 더 집을 LOT 이 없다(`exhausted`).
 */

const ZERO = new Prisma.Decimal(0);

export interface NeedRequestLine {
  itemId: bigint;
  requestedQty: Prisma.Decimal;
}

export interface NeedPickingLine {
  itemId: bigint;
  recommended: boolean;
  plannedQty: Prisma.Decimal;
  pickedQty: Prisma.Decimal;
}

export interface ItemNeed {
  itemId: bigint;
  requestedQty: Prisma.Decimal;
  pickedQty: Prisma.Decimal;
  remainingQty: Prisma.Decimal;
  plannedIssueQty: Prisma.Decimal;
  excessQty: Prisma.Decimal;
  fullyPicked: boolean;
}

/** 피킹이 하나라도 있으면 「피킹 출고」 방식이다(FR-011). */
export function hasPicking(lines: readonly NeedPickingLine[]): boolean {
  return lines.some((line) => line.pickedQty.gt(0));
}

/** 품목마다 — 요청 줄 순서. `exhausted` 는 그 창고에 더 집을 수 있는 LOT 이 없는 품목. */
export function itemNeeds(
  requestLines: readonly NeedRequestLine[],
  pickingLines: readonly NeedPickingLine[],
  exhausted: ReadonlySet<bigint> = new Set(),
): ItemNeed[] {
  const picking = hasPicking(pickingLines);
  const itemIds = [...new Set(requestLines.map((line) => line.itemId))];
  return itemIds.map((itemId) => {
    const requestedQty = sum(requestLines.filter((line) => line.itemId === itemId).map((line) => line.requestedQty));
    const own = pickingLines.filter((line) => line.itemId === itemId);
    const pickedQty = sum(own.map((line) => line.pickedQty));
    const remainingQty = requestedQty.minus(pickedQty);
    const plannedIssueQty = picking ? pickedQty : sum(own.filter((line) => line.recommended).map((line) => line.plannedQty));
    return {
      itemId,
      requestedQty,
      pickedQty,
      remainingQty,
      plannedIssueQty,
      excessQty: excessOf(plannedIssueQty, requestedQty),
      fullyPicked: remainingQty.lte(0) || exhausted.has(itemId),
    };
  });
}

export function excessOf(planned: Prisma.Decimal, requested: Prisma.Decimal): Prisma.Decimal {
  return Prisma.Decimal.max(planned.minus(requested), ZERO);
}

function sum(values: readonly Prisma.Decimal[]): Prisma.Decimal {
  return values.reduce((acc, value) => acc.plus(value), ZERO);
}
