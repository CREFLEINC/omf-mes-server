import { Span } from '../line-schedule/schedule';
import { PartDemand, PartSupply, earliestStart, latestNewStarts, latestSupplyStart, lotsOf, neededAt, sharePart, startBefore } from './part-flow';

const HOUR = 3_600_000;
/** 쉬는 때가 없는 라인 — 시각을 0 부터의 시간으로 읽는다. */
const always: Span[] = [[-100 * HOUR, 100 * HOUR]];
const hours = (ms: number | null): number | null => (ms === null ? null : ms / HOUR);
/** 조립은 시간당 100개. */
const assembly = (startAt: number, requiredQty: number, extra: Partial<PartDemand> = {}): PartDemand => ({
  startAt: startAt * HOUR, requiredQty, heldQty: 0, msPerPart: HOUR / 100, spans: always, ...extra,
});
/** 사출은 라인 한 대가 시간당 50개, LOT 200개. */
const injection = (planId: number, startAt: number, qty: number, extra: Partial<PartSupply> = {}): PartSupply => ({
  planId: BigInt(planId), producedQty: 0, remainingQty: qty, remainingMs: (qty / 50) * HOUR, endAt: (startAt + qty / 50) * HOUR, lotSize: 200, spans: always, ...extra,
});
const earliest = (demand: PartDemand, stock: number, supplies: PartSupply[]) => hours(earliestStart(demand, sharePart([demand], stock, supplies.flatMap(lotsOf))[0], 0));

describe('사출 부품이 조립에 넘어가는 시각', () => {
  it('부품이 조립보다 느리게 나오면 첫 LOT 보다 더 기다리고, 라인이 둘이면 첫 LOT 만 기다린다', () => {
    const demand = assembly(0, 1000);
    expect(earliest(demand, 0, [injection(1, 0, 1000)])).toBe(12);
    expect(earliest(demand, 0, [injection(1, 0, 600), injection(2, 0, 400)])).toBe(4);
    expect(earliest(demand, 400, [injection(1, 0, 600)])).toBe(4);
    expect(earliest(demand, 1000, [injection(1, 0, 600)])).toBe(0);
  });

  it('라인이 다른 때 시작해도 나오는 순서로 합친다', () => {
    const [first, late] = [injection(1, 0, 400), injection(2, 3, 400)];
    const [share] = sharePart([assembly(0, 800)], 0, [...lotsOf(late), ...lotsOf(first)]);
    expect(share.takes.map(({ lot, before }) => [lot.supply.planId, hours(lot.at), before])).toEqual([[1n, 4, 0], [2n, 7, 200], [1n, 8, 400], [2n, 11, 600]]);
    expect(earliest(assembly(0, 800), 0, [first, late])).toBe(5);
  });

  it('채우던 LOT 은 남은 자리만큼만 더 만들면 넘어가고 마지막 LOT 은 나머지다', () => {
    const lots = lotsOf(injection(1, 0, 450, { producedQty: 350 }));
    expect(lots.map(({ qty, at }) => [qty, hours(at)])).toEqual([[50, 1], [200, 5], [200, 9]]);
    expect(lotsOf(injection(1, 0, 250)).map(({ qty, at }) => [qty, hours(at)])).toEqual([[200, 4], [50, 5]]);
  });

  it('조립과 사출이 쉬는 시간을 건너뛴다', () => {
    const day: Span[] = [[8 * HOUR, 12 * HOUR], [13 * HOUR, 17 * HOUR], [32 * HOUR, 36 * HOUR]];
    expect(hours(startBefore(day, 14 * HOUR, 3 * HOUR))).toBe(10);
    expect(hours(startBefore(day, 12.5 * HOUR, HOUR))).toBe(11);
    // 사출 8시 시작 · 400개 8시간 → 12시, 17시. 조립은 200개를 2시간에 쓴다.
    const supply = injection(1, 8, 400, { endAt: 17 * HOUR, spans: day });
    expect(lotsOf(supply).map(({ at }) => hours(at))).toEqual([12, 17]);
    // 17시에 나오는 LOT 은 다음 날 8시에 집어도 되지만, 15시에 시작하면 그날 200개를 쓰고 이어진다.
    expect(earliest(assembly(8, 400, { spans: day }), 0, [supply])).toBe(15);
    expect(hours(neededAt(assembly(15, 400, { spans: day }), 200))).toBe(32);
    expect(earliest(assembly(8, 200, { spans: day }), 0, [injection(1, 13, 200, { endAt: 17 * HOUR, spans: day })])).toBe(32);
  });

  it('먼저 시작하는 조립이 재고와 먼저 나오는 LOT 을 갖고, 투입해 둔 부품은 그 계획만 쓴다', () => {
    const lots = lotsOf(injection(1, 0, 400));
    const shares = sharePart([assembly(0, 300), assembly(3, 500, { heldQty: 100 })], 200, lots);
    expect(shares.map(({ stockQty, takes, shortageQty }) => [stockQty, takes.map(({ qty, before }) => [qty, before]), shortageQty])).toEqual([
      [200, [[100, 200]], 0], [100, [[100, 100], [200, 200]], 100],
    ]);
  });

  it('LOT 크기나 끝을 모르면 양은 나누되 시각은 내지 않는다', () => {
    const demand = assembly(0, 500);
    for (const unknown of [{ lotSize: null }, { endAt: null }, { remainingMs: null }]) {
      const supply = injection(1, 0, 500, unknown);
      const [share] = sharePart([demand], 0, lotsOf(supply));
      expect([share.shortageQty, earliestStart(demand, share, 0), latestSupplyStart(demand, share, supply)]).toEqual([0, null, null]);
    }
  });

  it('조립 시작에 맞춰 이미 세운 사출 계획이 늦어도 시작할 시각', () => {
    const latest = (startAt: number) => {
      const demand = assembly(startAt, 1000);
      const supply = injection(1, 0, 1000);
      return hours(latestSupplyStart(demand, sharePart([demand], 0, lotsOf(supply))[0], supply));
    };
    expect([latest(12), latest(16), latest(8)]).toEqual([0, 4, -4]);
  });

  it('모자란 양은 라인 수마다 늦어도 준비할 시각을 내고, 더 늘려도 소용없으면 멈춘다', () => {
    const make = { lotSize: 200, msPerPart: HOUR / 50, setupMs: 2 * HOUR, spans: always };
    const starts = (stock: number, qty = 1000) => {
      const demand = assembly(12, qty);
      return latestNewStarts(demand, sharePart([demand], stock, [])[0], make).map(({ lineCount, startAt }) => [lineCount, hours(startAt)]);
    };
    expect(starts(0)).toEqual([[1, -2], [2, 6]]);
    // 재고 400개를 쓰는 4시간만큼 늦게 시작해도 된다.
    expect(starts(400)).toEqual([[1, 6], [2, 10]]);
    // 두 대면 나머지 50개 LOT 이 먼저 나와 그것을 쓰는 30분만큼 더 늦출 수 있다.
    expect(starts(0, 250)).toEqual([[1, 6], [2, 6.5]]);
    expect(starts(1000)).toEqual([]);
  });
});
