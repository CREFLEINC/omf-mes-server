import { workingSpans } from '../working-day/shift-capacity';
import { SchedulePlan, plannedLine, scheduleLine, setupMinutesOf } from './schedule';

const TZ = 'Asia/Ho_Chi_Minh';
const DAY = { startTime: '06:00:00', endTime: '18:00:00', breaks: [{ startTime: '11:00:00', endTime: '12:00:00' }] };
const NIGHT = { startTime: '18:00:00', endTime: '06:00:00', breaks: [{ startTime: '23:00:00', endTime: '00:00:00' }] };
const day = (date: string, extra: object = {}) => ({ date, closed: false, partial: null, ...extra });
/** 현지 시각 `MM-DD HH:mm`(2027년) ↔ ms. */
const at = (text: string): number => Date.parse(`2027-${text.replace(' ', 'T')}:00+07:00`);
const show = (ms: number | null): string | null => (ms === null ? null : new Date(ms + 7 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '));
const HOUR = 3_600_000;

const plan = (itemId: number, hours: number | null, extra: Partial<SchedulePlan> = {}): SchedulePlan => ({
  itemId: BigInt(itemId), moldId: itemId, windowStart: at('03-01 06:00'), windowEnd: at('03-01 18:00'), setupMinutes: null, moldChangeSeconds: 3600, purgeSeconds: 3600,
  fullMs: hours === null ? null : hours * HOUR, remainingMs: hours === null ? null : hours * HOUR, started: false, startedAt: null, running: false, finished: false, endedAt: null, stale: false, ...extra,
});
const spans = workingSpans([day('2027-03-01'), day('2027-03-02'), day('2027-03-03')], TZ, [DAY, NIGHT], '06:00:00');
const dayOnly = (days: ReturnType<typeof day>[]) => workingSpans(days, TZ, [DAY], '06:00:00');
const times = (rows: ReturnType<typeof scheduleLine>) => rows.map((row) => [show(row.setupStartAt), show(row.startAt), show(row.endAt)]);
const BEFORE = at('02-28 12:00');

describe('라인 예상 시각', () => {
  it('준비 시간 — 같은 품목이면 0, 품목이 바뀌면 퍼징, 금형도 바뀌면 교체까지, 사람이 정하면 그 값', () => {
    const next = plan(2, 1);
    expect(setupMinutesOf(next, null)).toBe(120);
    expect(setupMinutesOf(next, { itemId: 2n, moldId: 9, busyUntil: at('03-01 06:00') })).toBe(0);
    expect(setupMinutesOf(next, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') })).toBe(120);
    expect(setupMinutesOf(next, { itemId: 1n, moldId: 2, busyUntil: at('03-01 06:00') })).toBe(60);
    expect(setupMinutesOf({ ...next, moldId: null }, { itemId: 1n, moldId: null, busyUntil: at('03-01 06:00') })).toBe(120);
    expect(setupMinutesOf({ ...next, setupMinutes: 90 }, { itemId: 2n, moldId: 2, busyUntil: at('03-01 06:00') })).toBe(90);
    expect(setupMinutesOf({ ...next, setupMinutes: 0 }, null)).toBe(0);
  });

  it('라인이 멈췄다 다시 돌면 같은 품목이어도 퍼징한다 — 앞 계획이 교대를 넘겨 돌았으면 멈춘 것이 아니다', () => {
    const next = plan(1, 1, { windowStart: at('03-02 06:00'), windowEnd: at('03-02 18:00') });
    const setups = (rows: SchedulePlan[]) => scheduleLine(rows, spans, null, BEFORE).map((row) => row.setupMinutes);
    // 야간이 비었다 — 금형이 바뀌면 퍼징은 한 번만 하고 교체를 더한다.
    expect(setups([plan(1, 2), next])).toEqual([120, 60]);
    expect(setups([plan(2, 2), next])).toEqual([120, 120]);
    expect(setups([plan(1, 2), plan(1, 2, { windowStart: at('03-01 18:00'), windowEnd: at('03-02 06:00') }), next])).toEqual([120, 0, 0]);
    expect(setups([plan(1, 22), next])).toEqual([120, 0]);
  });

  it('차례로 선다 — 품목이 바뀔 때만 준비 시간이 들고 휴식은 건너뛴다', () => {
    const rows = scheduleLine([plan(1, 2), plan(1, 2), plan(2, 1)], spans, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') }, BEFORE);
    expect(times(rows)).toEqual([
      ['03-01 06:00', '03-01 06:00', '03-01 08:00'],
      ['03-01 08:00', '03-01 08:00', '03-01 10:00'],
      // 10시부터 준비 2시간 — 11~12시는 휴식이라 13시에 끝난다.
      ['03-01 10:00', '03-01 13:00', '03-01 14:00'],
    ]);
  });

  it('늦게 시작하면 뒤 계획도 밀리고 교대를 넘으면 다음 교대로 이어진다', () => {
    const plans = [plan(1, 9, { started: true, startedAt: at('03-01 07:30') }), plan(2, 4)];
    const late = scheduleLine(plans, spans, null, at('03-01 07:30'));
    expect(times(late)).toEqual([[null, '03-01 07:30', '03-01 17:30'], ['03-01 17:30', '03-01 19:30', '03-02 00:30']]);
    expect(times(plannedLine(plans, spans, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') }))).toEqual([
      ['03-01 06:00', '03-01 06:00', '03-01 16:00'], ['03-01 16:00', '03-01 18:00', '03-01 22:00'],
    ]);
    // 이미 절반을 만들었어도 계획 기준은 계획 수량 전부다.
    const half = [{ ...plans[0], remainingMs: HOUR }];
    expect(times(plannedLine(half, spans, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') }))).toEqual([['03-01 06:00', '03-01 06:00', '03-01 16:00']]);
  });

  it('만드는 중인 계획은 지금부터 남은 만큼만 돈다 — 뒤 차례를 먼저 시작했으면 앞 차례가 그 뒤에 선다', () => {
    const running = plan(2, 6, { started: true, startedAt: at('03-01 06:00'), remainingMs: 2 * HOUR });
    expect(times(scheduleLine([plan(1, 1), running], spans, null, at('03-01 13:00')))).toEqual([
      ['03-01 15:00', '03-01 17:00', '03-01 18:00'],
      [null, '03-01 06:00', '03-01 15:00'],
    ]);
  });

  it('끝난 계획은 실제 시각 그대로고, 시작 못 한 계획은 지금보다 앞설 수 없다', () => {
    const done = plan(1, 2, { started: true, finished: true, startedAt: at('03-01 06:00'), endedAt: at('03-01 07:00') });
    expect(times(scheduleLine([done, plan(1, 1)], spans, null, at('03-01 09:00')))).toEqual([
      [null, '03-01 06:00', '03-01 07:00'], ['03-01 09:00', '03-01 09:00', '03-01 10:00'],
    ]);
  });

  it('앞 계획이 일찍 끝나도 자기 교대 전에는 시작하지 않는다', () => {
    const night = plan(1, 1, { windowStart: at('03-01 18:00'), windowEnd: at('03-02 06:00') });
    expect(times(scheduleLine([plan(1, 2, { setupMinutes: 0 }), night], spans, null, BEFORE))[1]).toEqual(['03-01 18:00', '03-01 18:00', '03-01 19:00']);
  });

  it('쉬는 날은 건너뛰고 부분 가동일은 그 시각만 센다 — 가동 구간이 모자라면 끝을 모른다', () => {
    const days = dayOnly([day('2027-03-01'), day('2027-03-02', { closed: true }), day('2027-03-03', { partial: { startTime: '06:00:00', endTime: '09:00:00' } })]);
    const only = (hours: number) => times(scheduleLine([plan(1, hours, { setupMinutes: 0 })], days, null, BEFORE))[0][2];
    expect([only(11), only(12), only(14), only(15)]).toEqual(['03-01 18:00', '03-03 07:00', '03-03 09:00', null]);
  });

  it('멈춰 둔 계획은 순서가 앞이어도 지금 도는 계획이 끝난 뒤에 잇는다', () => {
    const begun = { started: true, startedAt: at('03-01 06:00') };
    const plans = [plan(1, 2, begun), plan(1, 1, { ...begun, running: true }), plan(1, 1)];
    expect(times(scheduleLine(plans, spans, null, at('03-01 07:00'))).map((row) => row[2])).toEqual(['03-01 10:00', '03-01 08:00', '03-01 11:00']);
  });

  it('오래 손대지 않은 계획은 끝을 내지 않고 뒤 계획을 밀지도 않는다 — 계획 기준에는 그대로 선다', () => {
    const plans = [plan(1, 5, { stale: true }), plan(2, 5, { stale: true, started: true, startedAt: at('03-01 06:00') }), plan(1, 1)];
    expect(times(scheduleLine(plans, spans, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') }, at('03-01 09:00')))).toEqual([
      [null, null, null], [null, '03-01 06:00', null], ['03-01 09:00', '03-01 09:00', '03-01 10:00'],
    ]);
    expect(times(plannedLine(plans.slice(0, 1), spans, { itemId: 1n, moldId: 1, busyUntil: at('03-01 06:00') }))).toEqual([['03-01 06:00', '03-01 06:00', '03-01 11:00']]);
  });

  it('표준 C/T 가 없으면 끝은 모르고, 뒤 계획은 그 교대가 끝난 뒤로 본다', () => {
    expect(times(scheduleLine([plan(1, null, { setupMinutes: 0 }), plan(1, 1)], spans, null, BEFORE))).toEqual([
      ['03-01 06:00', '03-01 06:00', null], ['03-01 18:00', '03-01 18:00', '03-01 19:00'],
    ]);
  });
});
