import { Prisma } from '@prisma/client';

import { NeedPickingLine, hasPicking, itemNeeds } from './need';

const D = (value: number) => new Prisma.Decimal(value);
const req = (itemId: bigint, qty: number) => ({ itemId, requestedQty: D(qty) });
const pick = (itemId: bigint, planned: number, picked: number, recommended = true, available?: boolean): NeedPickingLine => ({
  itemId, recommended, plannedQty: D(planned), pickedQty: D(picked), ...(available === undefined ? {} : { available }),
});
const plain = (needs: ReturnType<typeof itemNeeds>) => needs.map((n) => ({
  itemId: n.itemId, requested: n.requestedQty.toNumber(), picked: n.pickedQty.toNumber(), remaining: n.remainingQty.toNumber(),
  planned: n.plannedIssueQty.toNumber(), excess: n.excessQty.toNumber(), fullyPicked: n.fullyPicked, noLotLeft: n.noLotLeft,
}));

describe('통째 지시서 품목 값 (피처 021 data-model 파생 값)', () => {
  it('US1-1 피킹 0건 — 출고 예정은 추천 줄 계획 합, 집을 양 = 요청', () => {
    expect(plain(itemNeeds([req(1n, 150)], [pick(1n, 100, 0), pick(1n, 100, 0)]))).toEqual([
      { itemId: 1n, requested: 150, picked: 0, remaining: 150, planned: 200, excess: 50, fullyPicked: false, noLotLeft: false },
    ]);
  });

  it('US2-2 집을 양 = 품목 요청 − 집은 합(음수 가능) · 출고 예정은 집은 합(추천 밖 포함)', () => {
    const lines = [pick(1n, 100, 100), pick(1n, 100, 0), pick(1n, 80, 80, false)];
    expect(plain(itemNeeds([req(1n, 150)], lines))).toEqual([
      { itemId: 1n, requested: 150, picked: 180, remaining: -30, planned: 180, excess: 30, fullyPicked: true, noLotLeft: false },
    ]);
  });

  it('FR-011 피킹이 하나라도 있으면 지시서 전체가 피킹 출고 — 안 집은 품목의 출고 예정은 0', () => {
    const lines = [pick(1n, 100, 100), pick(2n, 50, 0)];
    expect(hasPicking(lines)).toBe(true);
    expect(plain(itemNeeds([req(1n, 50), req(2n, 30)], lines)).map((n) => [n.itemId, n.planned, n.fullyPicked])).toEqual([[1n, 100, true], [2n, 0, false]]);
  });

  it('US3-4 다 집음 = 집을 양 ≤ 0 ∨ 더 집을 LOT 없음', () => {
    const needs = itemNeeds([req(1n, 150), req(2n, 10)], [pick(1n, 100, 100)], new Set([1n]));
    expect(needs.map((n) => [n.itemId, n.remainingQty.toNumber(), n.fullyPicked])).toEqual([[1n, 50, true], [2n, 10, false]]);
  });

  it('#469 피킹 0건 — 지금 집을 수 없는 추천 줄(다른 W/O 로 나감 등)은 출고 예정에서 뺀다', () => {
    const lines = [pick(1n, 100, 0, true, false), pick(1n, 100, 0, true, false), pick(1n, 100, 0, true, true)];
    expect(plain(itemNeeds([req(1n, 200)], lines))[0]).toMatchObject({ planned: 100, excess: 0, remaining: 200 });
  });

  it('#469 피킹이 있으면 출고 예정은 집은 합 그대로 — 집을 수 있는지는 보지 않는다', () => {
    const lines = [pick(1n, 100, 100, true, true), pick(1n, 100, 0, true, false)];
    expect(plain(itemNeeds([req(1n, 200)], lines))[0]).toMatchObject({ planned: 100 });
  });

  it('#469 집을 LOT 없음 = 덜 집었는데 더 집을 LOT 없음(하나도 못 집은 경우 포함) · 요청을 채우면 다 집음만', () => {
    const needs = itemNeeds(
      [req(1n, 200), req(2n, 50), req(3n, 100)],
      [pick(1n, 100, 100), pick(3n, 100, 100)],
      new Set([1n, 2n, 3n]),
    );
    expect(needs.map((n) => [n.itemId, n.fullyPicked, n.noLotLeft])).toEqual([[1n, true, true], [2n, true, true], [3n, true, false]]);
  });

  it('같은 품목 요청 줄이 여럿이면 합친다 · 초과 = max(예정 − 요청, 0)', () => {
    expect(plain(itemNeeds([req(1n, 10), req(1n, 15)], [pick(1n, 20, 0)]))[0]).toMatchObject({ requested: 25, planned: 20, excess: 0 });
  });
});
