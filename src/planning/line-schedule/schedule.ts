/** UTC ms 의 [시작, 끝). */
export type Span = readonly [number, number];

/** 라인이 앞에 무엇을 만들었나 — 준비 시간을 정한다. */
export interface Setting {
  itemId: bigint;
  moldId: number | null;
}

/** 라인의 앞 계획 — `busyUntil` 까지는 라인이 돌았다고 본다(그 교대의 끝, 넘겨 돌았으면 그 끝). */
export interface Previous extends Setting {
  busyUntil: number;
}

export interface SchedulePlan extends Setting {
  /** 계획일 그 교대의 시작·끝. */
  windowStart: number;
  windowEnd: number;
  /** 사람이 정한 준비 시간(분) — null 이면 자동. */
  setupMinutes: number | null;
  moldChangeSeconds: number;
  purgeSeconds: number;
  /** 계획 수량 전부와 남은 수량을 만드는 가동 시간(ms · 예상 중단 비율 포함) — 표준 C/T 가 없으면 null. */
  fullMs: number | null;
  remainingMs: number | null;
  /** 첫 작업 시작 — 실적만 있고 작업 기록이 없으면 `started` 인데 null 이다. */
  started: boolean;
  startedAt: number | null;
  /** 지금 작업이 돌고 있다 — 시작했는데 아니면 멈춰 둔 것이다. */
  running: boolean;
  /** W/O 가 모두 끝났다 — `endedAt` 은 마지막 작업 종료. */
  finished: boolean;
  endedAt: number | null;
  /** 오래 손대지 않은 계획 — 언제 만들지 모르므로 라인을 쓰지 않는다고 보고 예상 끝을 내지 않는다. */
  stale: boolean;
}

export interface ScheduledPlan {
  /** 시작한 계획은 사람이 정한 값만 — 자동이면 null 이다. */
  setupMinutes: number | null;
  /** 준비 시작 · 생산 시작 · 끝. 시작한 계획의 준비 시작은 모른다(null). */
  setupStartAt: number | null;
  startAt: number | null;
  endAt: number | null;
}

/**
 * 준비 시간(분) — 같은 품목이 이어지면 0, 품목이 바뀌면 퍼징, 금형도 바뀌면 교체까지(사용자 결정 2026-12-29).
 * 라인이 멈췄다 다시 돌면 같은 품목이어도 퍼징한다(사용자 결정 2026-12-16). 앞 계획이 없으면 무슨 금형이 걸려 있는지 모르므로 교체와 퍼징을 모두 넣는다(사용자 결정 2026-12-29).
 */
export function setupMinutesOf(plan: SchedulePlan, previous: Previous | null): number {
  if (plan.setupMinutes !== null) return plan.setupMinutes;
  if (previous === null) return (plan.purgeSeconds + plan.moldChangeSeconds) / 60;
  if (previous.itemId === plan.itemId) return previous.busyUntil < plan.windowStart ? plan.purgeSeconds / 60 : 0;
  // 둘 다 금형을 모르면 같은 금형이라고 볼 수 없다.
  const sameMold = plan.moldId !== null && previous.moldId === plan.moldId;
  return (plan.purgeSeconds + (sameMold ? 0 : plan.moldChangeSeconds)) / 60;
}

/** 끝이 `at` 뒤인 첫 구간의 자리 — 나눠 맡기기가 한 번에 수십만 번 물어 처음부터 훑지 않는다. */
function spanIndexAfter(spans: readonly Span[], at: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle][1] > at) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** `at` 이후 처음 일하는 순간 — 가동 구간이 더 없으면 null. `spans` 는 시각 순이고 겹치지 않는다. */
export function nextWorkAt(spans: readonly Span[], at: number): number | null {
  const index = spanIndexAfter(spans, at);
  return index === spans.length ? null : Math.max(spans[index][0], at);
}

/** `at` 부터 가동 시간 `workMs` 를 다 쓴 순간 — 휴식·휴일은 건너뛴다. 가동 구간이 모자라면 null. */
export function finishAt(spans: readonly Span[], at: number, workMs: number): number | null {
  if (workMs <= 0) return at;
  let left = workMs;
  for (let index = spanIndexAfter(spans, at); index < spans.length; index += 1) {
    const [start, end] = spans[index];
    const from = Math.max(start, at);
    if (left <= end - from) return from + left;
    left -= end - from;
  }
  return null;
}

/**
 * 라인 하나의 예상 시각 — `plans` 는 만드는 차례, 결과도 같은 차례다. 한 라인은 한 번에 하나를 만든다.
 *  - 끝난 계획은 실제 시각 그대로다.
 *  - 만드는 중인 계획은 지금부터 남은 수량만큼 더 돈다 — 멈췄던 시간은 남은 수량에 이미 들어 있다. 멈춰 둔 계획은 지금 도는 계획이 끝난 뒤에 잇는다.
 *  - 시작하지 않은 계획은 그 뒤에 차례로 선다. 자기 교대 시작이나 지금보다 앞설 수 없다.
 * 오래 손대지 않은 계획(`stale`)은 건너뛴다 — 세면 잊은 계획 하나가 뒤를 며칠씩 민다.
 * 표준 C/T 가 없어 끝을 모르는 계획은 자기 교대 끝까지 라인을 쓴다고 보고 뒤를 잇는다.
 */
export function scheduleLine(plans: readonly SchedulePlan[], spans: readonly Span[], previous: Previous | null, now: number): ScheduledPlan[] {
  const result = new Map<SchedulePlan, ScheduledPlan>();
  let cursor = -Infinity;
  let last = previous;
  const occupy = (plan: SchedulePlan, until: number): void => {
    cursor = Math.max(cursor, until);
    last = { itemId: plan.itemId, moldId: plan.moldId, busyUntil: Math.max(cursor, plan.windowEnd) };
  };

  for (const plan of plans.filter((row) => row.stale)) result.set(plan, { setupMinutes: plan.setupMinutes, setupStartAt: null, startAt: plan.startedAt, endAt: null });
  const live = plans.filter((plan) => !plan.stale);
  const finished = live.filter((plan) => plan.finished).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  for (const plan of finished) {
    result.set(plan, { setupMinutes: plan.setupMinutes, setupStartAt: null, startAt: plan.startedAt, endAt: plan.endedAt });
    occupy(plan, plan.endedAt ?? -Infinity);
  }
  const working = live.filter((row) => row.started && !row.finished);
  for (const plan of [...working.filter((row) => row.running), ...working.filter((row) => !row.running)]) {
    const endAt = plan.remainingMs === null ? null : finishAt(spans, plan.running ? now : Math.max(now, cursor), plan.remainingMs);
    result.set(plan, { setupMinutes: plan.setupMinutes, setupStartAt: null, startAt: plan.startedAt, endAt });
    occupy(plan, endAt ?? Math.max(now, plan.windowEnd));
  }
  for (const plan of live.filter((row) => !row.started && !row.finished)) {
    const setupMinutes = setupMinutesOf(plan, last);
    const setupStartAt = nextWorkAt(spans, Math.max(cursor, plan.windowStart, now));
    const setupEndAt = setupStartAt === null ? null : finishAt(spans, setupStartAt, setupMinutes * 60_000);
    const startAt = setupEndAt === null ? null : nextWorkAt(spans, setupEndAt);
    const endAt = startAt === null || plan.remainingMs === null ? null : finishAt(spans, startAt, plan.remainingMs);
    result.set(plan, { setupMinutes, setupStartAt, startAt, endAt });
    occupy(plan, endAt ?? Math.max(startAt ?? cursor, plan.windowEnd));
  }
  return plans.map((plan) => result.get(plan) as ScheduledPlan);
}

/** 늦지 않고 계획대로 했을 때의 시각 — 지금과 실적을 보지 않는다. 밀린 시간은 이것과 견준다. */
export function plannedLine(plans: readonly SchedulePlan[], spans: readonly Span[], previous: Previous | null): ScheduledPlan[] {
  return scheduleLine(plans.map((plan) => ({ ...plan, started: false, running: false, finished: false, stale: false, remainingMs: plan.fullMs })), spans, previous, -Infinity);
}
