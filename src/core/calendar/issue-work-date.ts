const DAY_MS = 24 * 60 * 60 * 1000;

/** 0 = 일요일. 주 5일제는 월~금, 주 6일제는 월~토가 근무일이다. 공휴일·근무달력은 보지 않는다(spec 가정). */
export function isWorkingDay(date: Date, weeklyWorkingDays: 5 | 6): boolean {
  const weekday = date.getUTCDay();
  return weekday !== 0 && (weeklyWorkingDays === 6 || weekday !== 6);
}

/**
 * 출고 작업일 — 생산일에서 근무일만 `n` 일 거슬러 간 날(기본 1 = 직전 근무일). 생산일이 휴일이어도 그 앞
 * 근무일이다.
 *
 * 날짜는 공장 현지 날짜(YYYY-MM-DD)로 주고받는다. 요일은 그 문자열의 달력 날짜로만 세므로 시간대 변환이 없다.
 */
export function issueWorkDate(productionDate: string, weeklyWorkingDays: 5 | 6, n = 1): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(productionDate)) throw new Error(`YYYY-MM-DD 가 아니다: ${productionDate}`);
  let date = new Date(`${productionDate}T00:00:00.000Z`);
  for (let counted = 0; counted < n; ) {
    date = new Date(date.getTime() - DAY_MS);
    if (isWorkingDay(date, weeklyWorkingDays)) counted += 1;
  }
  return date.toISOString().slice(0, 10);
}

/** `date` 에서 근무일만 `n` 일 앞으로 간 날 — `issueWorkDate` 의 반대 방향이다. */
export function workDateAfter(date: string, weeklyWorkingDays: 5 | 6, n: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`YYYY-MM-DD 가 아니다: ${date}`);
  let at = new Date(`${date}T00:00:00.000Z`);
  for (let counted = 0; counted < n; ) {
    at = new Date(at.getTime() + DAY_MS);
    if (isWorkingDay(at, weeklyWorkingDays)) counted += 1;
  }
  return at.toISOString().slice(0, 10);
}

/**
 * 지연 근무일 — 보낸 업무일 다음 근무일(받을 기한)이 지난 뒤로 `today` 까지 센 근무일 수. 기한 안이면 0
 * (사용자 결정 2026-12-20 · 이동 중 재고). 날짜는 공장 현지 YYYY-MM-DD.
 */
export function lateWorkingDays(sentDate: string, today: string, weeklyWorkingDays: 5 | 6): number {
  let at = workDateAfter(sentDate, weeklyWorkingDays, 1);
  let late = 0;
  for (;;) {
    at = workDateAfter(at, weeklyWorkingDays, 1);
    if (at > today) return late;
    late += 1;
  }
}

/**
 * 오늘 지연이 아닌 가장 이른 보낸 업무일 — 이보다 먼저 보내고 안 받았으면 지연이다. 늦게 보낼수록 덜 늦으므로(`lateWorkingDays`)
 * 오늘에서 하루씩 거슬러 찾는다. DB 가 줄마다 날짜 하나와 견줘 지연을 가린다(창고 간 수불 · 사용자 결정 2026-12-21).
 */
export function firstOnTimeDate(today: string, weeklyWorkingDays: 5 | 6): string {
  let at = today;
  for (;;) {
    const before = new Date(Date.parse(`${at}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);
    if (lateWorkingDays(before, today, weeklyWorkingDays) > 0) return at;
    at = before;
  }
}
