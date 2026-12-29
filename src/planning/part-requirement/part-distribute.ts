import { Previous, SchedulePlan, ScheduledPlan, Setting, Span, finishAt, nextWorkAt, setupMinutesOf } from '../line-schedule/schedule';
import { startBefore } from './part-flow';

const QTY_EPSILON = 1e-6;

/** 라인의 빈 시간 — 다음 계획을 밀지 않고 `until` 까지 쓸 수 있다. 준비 시간은 바로 앞에 만든 것에 달려 있다. */
export interface Gap {
  from: number;
  until: number;
  setupMs: number;
}

export interface FreeLine {
  lineId: bigint;
  /** 부품 하나를 만드는 가동 시간(ms · 라인의 예상 중단 비율 포함). */
  msPerPart: number;
  spans: readonly Span[];
  gaps: readonly Gap[];
}

export interface PlacedLot {
  qty: number;
  /** 이 LOT 앞에서 준비를 했으면 그 시작. */
  setupStartAt: number | null;
  startAt: number;
  readyAt: number;
  gap: Gap;
}

export interface Distribution {
  lots: Map<bigint, PlacedLot[]>;
  /** 가동 시간을 아는 기간 안에 넣을 자리가 없어 맡기지 못한 양. */
  unplacedQty: number;
}

export type PartSetting = Setting & Pick<SchedulePlan, 'moldChangeSeconds' | 'purgeSeconds'>;

/**
 * 라인의 빈 시간들 — `expected` 는 `scheduleLine` 의 결과다. 시작하지 않은 계획은 자기 교대보다 앞서 서지 않으므로 빈 시간은 늘 다음 교대 앞에서 끝난다 —
 * 그래서 새 계획을 그 교대의 맨 뒤에 저장해도 이 차례가 된다.
 * `windowStartOf` 는 그 순간이 든 교대의 시작이다.
 */
export function gapsOf(
  line: { plans: readonly SchedulePlan[]; expected: readonly ScheduledPlan[]; spans: readonly Span[]; previous: Previous | null },
  part: PartSetting, windowStartOf: (at: number) => number, now: number,
): Gap[] {
  const rank = (plan: SchedulePlan): number => (plan.finished ? 0 : plan.running ? 1 : plan.started ? 2 : 3);
  const rows = line.plans.map((plan, index) => ({ plan, expected: line.expected[index] })).filter(({ plan }) => !plan.stale)
    .sort((a, b) => rank(a.plan) - rank(b.plan) || (a.plan.finished ? (a.plan.endedAt ?? 0) - (b.plan.endedAt ?? 0) : 0));
  const asPlan = (windowStart: number): SchedulePlan => ({
    ...part, windowStart, windowEnd: windowStart, setupMinutes: null, fullMs: null, remainingMs: null,
    started: false, startedAt: null, running: false, finished: false, endedAt: null, stale: false,
  });
  const gaps: Gap[] = [];
  let cursor = now;
  let last = line.previous;
  const open = (until: number): void => {
    const from = nextWorkAt(line.spans, cursor);
    if (from !== null && from < until) gaps.push({ from, until, setupMs: setupMinutesOf(asPlan(windowStartOf(from)), last) * 60_000 });
  };
  for (const { plan, expected } of rows) {
    if (!plan.started && !plan.finished && expected.startAt !== null) {
      // 이 부품을 끼우면 다음 계획의 준비가 길어질 수 있다 — 그 준비까지 하고도 제때 시작하게 비운다.
      const nextSetup = setupMinutesOf(plan, { itemId: part.itemId, moldId: part.moldId, busyUntil: -Infinity });
      open(startBefore(line.spans, expected.startAt, nextSetup * 60_000));
    }
    const endAt = expected.endAt ?? (plan.finished ? -Infinity : Math.max(expected.startAt ?? now, plan.windowEnd));
    cursor = Math.max(cursor, endAt);
    last = { itemId: plan.itemId, moldId: plan.moldId, busyUntil: Math.max(endAt, plan.windowEnd) };
  }
  open(Infinity);
  return gaps;
}

/** 그 라인에 LOT 하나를 더 맡기면 — 맡던 빈 시간에 이어 붙이고, 안 들어가면 다음 빈 시간에서 다시 준비한다. */
function nextLot(line: FreeLine, placed: readonly PlacedLot[], qty: number): PlacedLot | null {
  const last = placed.at(-1);
  for (const gap of line.gaps.slice(last === undefined ? 0 : line.gaps.indexOf(last.gap))) {
    const setupStartAt = last?.gap === gap ? null : gap.from;
    const madeReadyAt = last?.gap === gap ? last.readyAt : finishAt(line.spans, gap.from, gap.setupMs);
    const startAt = madeReadyAt === null ? null : nextWorkAt(line.spans, madeReadyAt);
    const readyAt = startAt === null ? null : finishAt(line.spans, startAt, qty * line.msPerPart);
    if (startAt === null || readyAt === null) return null;
    if (readyAt <= gap.until) return { qty, setupStartAt, startAt, readyAt, gap };
  }
  return null;
}

/** LOT 을 하나씩, 가장 먼저 끝낼 수 있는 라인에 맡긴다. 같으면 이미 맡은 라인, 그다음은 `lines` 의 앞 라인이다. */
export function distribute(lines: readonly FreeLine[], quantity: number, lotSize: number): Distribution {
  const lots = new Map<bigint, PlacedLot[]>(lines.map((line) => [line.lineId, []]));
  // 방금 맡은 라인과 수량이 달라지는 마지막 LOT 만 다시 센다 — 라인 80대에 LOT 수백 개면 매번 다 세는 데 몇 초가 걸린다.
  const next = new Map<FreeLine, { qty: number; lot: PlacedLot | null }>();
  let left = quantity;
  while (left > QTY_EPSILON) {
    const qty = Math.min(lotSize, left);
    let best: { line: FreeLine; placed: PlacedLot[]; lot: PlacedLot } | null = null;
    for (const line of lines) {
      const placed = lots.get(line.lineId) as PlacedLot[];
      const known = next.get(line);
      const lot = known?.qty === qty ? known.lot : nextLot(line, placed, qty);
      next.set(line, { qty, lot });
      if (lot === null) continue;
      if (best === null || lot.readyAt < best.lot.readyAt || (lot.readyAt === best.lot.readyAt && best.placed.length === 0 && placed.length > 0)) best = { line, placed, lot };
    }
    if (best === null) break;
    best.placed.push(best.lot);
    next.delete(best.line);
    left -= best.lot.qty;
  }
  return { lots, unplacedQty: left > QTY_EPSILON ? left : 0 };
}

/** 조립이 `afterMs` 만큼 만든 뒤 이 부품을 집으려면 `at` 까지 기다려야 한다. */
export interface Hold {
  afterMs: number;
  at: number;
}

export interface AssemblyRun {
  endAt: number | null;
  waits: { from: number; to: number }[];
}

/** 제때 시작해서 부품이 떨어질 때마다 멈추고 기다리는 조립. */
export function runAssembly(spans: readonly Span[], startAt: number, workMs: number, holds: readonly Hold[]): AssemblyRun {
  const waits: AssemblyRun['waits'] = [];
  let at = startAt;
  let done = 0;
  for (const hold of [...holds].sort((a, b) => a.afterMs - b.afterMs)) {
    const usedAt = finishAt(spans, at, hold.afterMs - done);
    const from = usedAt === null ? null : nextWorkAt(spans, usedAt);
    const to = nextWorkAt(spans, hold.at);
    if (from === null || to === null) return { endAt: null, waits };
    done = hold.afterMs;
    at = from;
    if (to <= from) continue;
    waits.push({ from, to });
    at = to;
  }
  return { endAt: finishAt(spans, at, workMs - done), waits };
}

/** 조립이 가장 일찍 끝나는 라인들 — 한 대씩 더해 보고 더 당겨지지 않으면 멈춘다. `endAtOf` 는 그 라인들로 만들 때의 조립 끝. */
export function chooseLines(lines: readonly FreeLine[], endAtOf: (lines: readonly FreeLine[]) => number): FreeLine[] {
  let chosen: FreeLine[] = [];
  let endAt = Infinity;
  while (chosen.length < lines.length) {
    let best: { line: FreeLine; endAt: number } | null = null;
    for (const line of lines) {
      if (chosen.includes(line)) continue;
      const next = endAtOf([...chosen, line]);
      if (best === null || next < best.endAt) best = { line, endAt: next };
    }
    if (best === null || (chosen.length > 0 && best.endAt >= endAt)) break;
    chosen = [...chosen, best.line];
    endAt = best.endAt;
  }
  return chosen;
}

/** 고른 라인 가운데 하나를 빼도 조립이 끝나는 시각이 같은 라인. */
export function unneededLines(chosen: readonly FreeLine[], endAtOf: (lines: readonly FreeLine[]) => number): FreeLine[] {
  if (chosen.length < 2) return [];
  const endAt = endAtOf(chosen);
  return chosen.filter((line) => endAtOf(chosen.filter((other) => other !== line)) <= endAt);
}
