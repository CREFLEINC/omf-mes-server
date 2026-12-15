import { Prisma } from '@prisma/client';

/**
 * 통째 지시서의 품목 단위 값(피처 021 data-model 「파생 값」) — 저장하지 않는다.
 * 집을 양 = 품목 요청 − 품목 집은 합(음수일 수 있다 — LOT 통째라 더 집는다). 출고 예정 = 피킹 0건이면 추천 줄 계획 합,
 * 아니면 집은 합(두 방식을 섞지 않는다 · FR-011). 다 집음 = 집을 양 ≤ 0, 또는 그 창고에 더 집을 LOT 이 없다(`exhausted`).
 *
 * omf-all-around#469 — 피킹 0건의 출고 예정은 **지금 이 창고에서 집을 수 있는 추천 줄**만 더한다(`available` 이 거짓인 줄 ·
 * 다른 W/O 로 나갔거나 다른 지시서가 집었거나 보류 등으로 막힌 LOT 은 뺀다). 집을 LOT 없음 = 집을 양 > 0 인데 더 집을 LOT 이
 * 없다 — 「다 집음」과 화면이 가르게 따로 낸다(`fullyPicked` 는 출고 완료 판정이라 그대로 둔다).
 *
 * 품목 단위 피킹 1단계 ② — 피킹 0건의 출고 예정은 `guided`(위치 안내 배정 · 지금 완료하면 나갈 양)가 있으면 그것을 쓴다.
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
  /** 그 LOT 을 지금 이 창고에서 집을 수 있는가(#469). 모르면 생략 — 생략은 집을 수 있는 것으로 본다. */
  available?: boolean;
}

export interface ItemNeed {
  itemId: bigint;
  requestedQty: Prisma.Decimal;
  pickedQty: Prisma.Decimal;
  remainingQty: Prisma.Decimal;
  plannedIssueQty: Prisma.Decimal;
  excessQty: Prisma.Decimal;
  fullyPicked: boolean;
  /** 집을 LOT 없음 — 요청보다 덜 집었는데 이 창고에 더 집을 LOT 이 없다(#469). */
  noLotLeft: boolean;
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
  guided?: ReadonlyMap<bigint, Prisma.Decimal>,
): ItemNeed[] {
  const picking = hasPicking(pickingLines);
  const itemIds = [...new Set(requestLines.map((line) => line.itemId))];
  return itemIds.map((itemId) => {
    const requestedQty = sum(requestLines.filter((line) => line.itemId === itemId).map((line) => line.requestedQty));
    const own = pickingLines.filter((line) => line.itemId === itemId);
    const pickedQty = sum(own.map((line) => line.pickedQty));
    const remainingQty = requestedQty.minus(pickedQty);
    const plannedIssueQty = picking
      ? pickedQty
      : guided !== undefined
        ? (guided.get(itemId) ?? ZERO)
        : sum(own.filter((line) => line.recommended && line.available !== false).map((line) => line.plannedQty));
    return {
      itemId,
      requestedQty,
      pickedQty,
      remainingQty,
      plannedIssueQty,
      excessQty: excessOf(plannedIssueQty, requestedQty),
      fullyPicked: remainingQty.lte(0) || exhausted.has(itemId),
      noLotLeft: remainingQty.gt(0) && exhausted.has(itemId),
    };
  });
}

/**
 * 피킹 줄이 채우는 품목 — 그 줄이 가리키는 요청 줄의 품목. 재생재 줄은 신재 요청 줄을 채우므로 신재로 센다(사용자 결정 2026-12-16).
 * 요청 줄을 가리키지 않는 줄은 자기 품목.
 */
export function needItemOf(
  requestLines: readonly { material_issue_request_line_id: bigint; item_id: bigint }[],
): (line: { item_id: bigint; material_issue_request_line_id: bigint | null }) => bigint {
  const itemOf = new Map(requestLines.map((line) => [line.material_issue_request_line_id, line.item_id]));
  return (line) => (line.material_issue_request_line_id === null ? undefined : itemOf.get(line.material_issue_request_line_id)) ?? line.item_id;
}

export function excessOf(planned: Prisma.Decimal, requested: Prisma.Decimal): Prisma.Decimal {
  return Prisma.Decimal.max(planned.minus(requested), ZERO);
}

function sum(values: readonly Prisma.Decimal[]): Prisma.Decimal {
  return values.reduce((acc, value) => acc.plus(value), ZERO);
}
