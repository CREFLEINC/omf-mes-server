import { SchedulePlan, scheduleLine } from '../line-schedule/schedule';
import { FreeLine, Gap, chooseLines, distribute, gapsOf, runAssembly, unneededLines } from './part-distribute';

const HOUR = 3_600_000;
const SPANS = [[0, 100 * HOUR]] as const;
const gap = (from: number, until = Infinity, setup = 2): Gap => ({ from: from * HOUR, until: until * HOUR, setupMs: setup * HOUR });
/** 사출 시간당 50개. */
const line = (lineId: bigint, ...gaps: Gap[]): FreeLine => ({ lineId, msPerPart: HOUR / 50, spans: SPANS, gaps });
/** 조립은 12시부터 시간당 100개로 600개 — LOT 200개씩. */
const run = (lines: readonly FreeLine[]) => {
  const lots = [...distribute(lines, 600, 200).lots.values()].flat().sort((a, b) => a.readyAt - b.readyAt);
  return runAssembly(SPANS, 12 * HOUR, 6 * HOUR, lots.map((lot, index) => ({ afterMs: index * 2 * HOUR, at: lot.readyAt })));
};
const endAtOf = (lines: readonly FreeLine[]) => run(lines).endAt ?? Infinity;
const hours = (lots: readonly { startAt: number; readyAt: number }[] | undefined) => lots?.map((lot) => [lot.startAt / HOUR, lot.readyAt / HOUR]);

const [one, three, four] = [line(1n, gap(6)), line(3n, gap(6)), line(4n, gap(8))];

describe('사출기 나눠 맡기기', () => {
  it('1대면 조립이 두 번 끊기고, 2대면 안 끊기고, 3대째는 빼도 된다', () => {
    expect([run([one]).endAt, run([one]).waits]).toEqual([22 * HOUR, [{ from: 14 * HOUR, to: 16 * HOUR }, { from: 18 * HOUR, to: 20 * HOUR }]]);
    expect(run([one, three])).toEqual({ endAt: 18 * HOUR, waits: [] });
    expect(unneededLines([one, three], endAtOf)).toEqual([]);
    expect(unneededLines([one, three, four], endAtOf)).toContain(four);
  });

  it('라인을 고르지 않으면 조립이 가장 일찍 끝나는 가장 적은 대수를 고른다', () => {
    expect(chooseLines([four, one, three], endAtOf)).toEqual([one, four]);
    expect(run([one, four]).endAt).toBe(18 * HOUR);
    // 한 대뿐이거나 늦게 비는 라인을 더해도 소용없으면 한 대다.
    expect(chooseLines([one, line(5n, gap(60))], endAtOf)).toEqual([one]);
  });

  it('LOT 은 먼저 끝나는 라인에 가고, 빈 시간에 안 들어가면 다음 빈 시간에서 다시 준비한다', () => {
    const { lots } = distribute([one, four], 500, 200);
    expect([hours(lots.get(1n)), hours(lots.get(4n))]).toEqual([[[8, 12], [12, 14]], [[10, 14]]]);
    const split = distribute([line(1n, gap(0, 8), gap(10, Infinity, 1))], 600, 200);
    expect(hours(split.lots.get(1n))).toEqual([[2, 6], [11, 15], [15, 19]]);
    expect(split.lots.get(1n)?.map((lot) => lot.setupStartAt)).toEqual([0, 10 * HOUR, null]);
    expect(distribute([line(1n, gap(0, 8))], 600, 200).unplacedQty).toBe(400);
  });

  it('빈 시간은 만드는 중인 계획 뒤와 다음 교대 계획 앞이고, 다음 계획의 준비가 길어지는 만큼 비운다', () => {
    const plan = (extra: Partial<SchedulePlan>): SchedulePlan => ({
      itemId: 1n, moldId: 1, windowStart: 0, windowEnd: 12 * HOUR, setupMinutes: null, moldChangeSeconds: 3600, purgeSeconds: 3600, fullMs: 4 * HOUR, remainingMs: 4 * HOUR,
      started: false, startedAt: null, running: false, finished: false, endedAt: null, stale: false, ...extra,
    });
    const part = { itemId: 9n, moldId: 9, moldChangeSeconds: 3600, purgeSeconds: 3600 };
    const see = (plans: SchedulePlan[], now = 0) => gapsOf({ plans, expected: scheduleLine(plans, SPANS, null, now), spans: SPANS, previous: null }, part, (at) => Math.floor(at / (12 * HOUR)) * 12 * HOUR, now)
      .map((row) => [row.from / HOUR, row.until / HOUR, row.setupMs / HOUR]);
    const running = plan({ started: true, startedAt: 0, running: true });
    // 같은 품목이 이어지던 다음 교대 계획(준비 0)은 사이에 끼면 금형 교체와 퍼징 2시간이 든다.
    expect(see([running, plan({ windowStart: 12 * HOUR, windowEnd: 24 * HOUR })])).toEqual([[4, 10, 2], [16, Infinity, 2]]);
    expect(see([plan({ finished: true, started: true, endedAt: 3 * HOUR, itemId: 9n, moldId: 9 })], 5 * HOUR)).toEqual([[5, Infinity, 0]]);
    expect(see([])).toEqual([[0, Infinity, 2]]);
    // 일찍 끝났어도 그 교대 끝까지는 돈 것으로 봐, 바로 다음 교대에 같은 품목을 만들면 준비가 없다. 오래 손대지 않은 계획은 라인을 쓰지 않는다.
    expect(see([plan({ finished: true, started: true, endedAt: 3 * HOUR, itemId: 9n, moldId: 9 })], 13 * HOUR)).toEqual([[13, Infinity, 0]]);
    expect(see([plan({ started: true, startedAt: 0, stale: true })])).toEqual([[0, Infinity, 2]]);
  });
});
