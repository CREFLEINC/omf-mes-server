import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';

/** 계약 `ShiftBreak`. 시각은 공장 현지 `HH:MM:SS`. */
export interface ShiftBreak {
  breakName: string;
  startTime: string;
  endTime: string;
}

/** 교대 시각 — `HH:MM:SS`. */
interface ShiftTimes {
  startTime: string;
  endTime: string;
}

const DAY_SECONDS = 24 * 60 * 60;

function secondsOf(time: string): number {
  const [hours, minutes, seconds] = time.split(':').map(Number);
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * 교대 시작부터 몇 초 뒤인가 — 자정을 넘는 교대도 한 줄로 편다(20:00 시작이면 23:30 은 3.5시간, 00:30 은 4.5시간).
 * 교대 끝은 늘 (0, 24시간) 안이다 — 시작과 끝이 같은 교대는 등록하지 않는다.
 */
function sinceStart(shift: ShiftTimes, time: string): number {
  return (secondsOf(time) - secondsOf(shift.startTime) + DAY_SECONDS) % DAY_SECONDS;
}

/** 교대 시작 기준 [시작, 끝) 초 — 끝이 시작보다 앞이면 휴식이 교대 시작을 넘어간 것이다. */
export function breakSpan(shift: ShiftTimes, item: Pick<ShiftBreak, 'startTime' | 'endTime'>): { from: number; to: number } {
  return { from: sinceStart(shift, item.startTime), to: sinceStart(shift, item.endTime) };
}

/** 교대 시작에 가까운 휴식부터 — 야간 20:00~08:00 이면 23:30 휴식이 02:00 휴식보다 앞이다. */
export function sortBreaks<T extends Pick<ShiftBreak, 'startTime'>>(shift: ShiftTimes, breaks: readonly T[]): T[] {
  return [...breaks].sort((left, right) => sinceStart(shift, left.startTime) - sinceStart(shift, right.startTime));
}

/**
 * 휴식은 교대 시간 안이고 서로 겹치지 않는다. 맞닿는 것(12:00~13:00 · 13:00~13:10)은 겹침이 아니다.
 * ⛔ 시각을 그대로 비교하지 않는다 — 야간 교대의 23:30~00:30 휴식은 끝이 시작보다 작아도 교대 안이다.
 */
export function assertBreaks(shift: ShiftTimes, breaks: readonly ShiftBreak[]): void {
  const errors: ErrorItem[] = [];
  const shiftEnd = sinceStart(shift, shift.endTime);
  const inside: { index: number; from: number; to: number }[] = [];
  breaks.forEach((item, index) => {
    const path = `breaks[${index}]`;
    if (item.breakName.trim() === '') {
      errors.push({ scope: 'field', field: `${path}.breakName`, code: ERROR_CODE.REQUIRED, message: '휴식 이름을 입력하세요.' });
    }
    if (item.startTime === item.endTime) {
      errors.push({ scope: 'field', field: `${path}.endTime`, code: ERROR_CODE.INVALID, message: '휴식 종료는 시작과 같을 수 없습니다.' });
      return;
    }
    const span = breakSpan(shift, item);
    if (span.to < span.from || span.to > shiftEnd) {
      errors.push({ scope: 'field', field: `${path}.startTime`, code: ERROR_CODE.RANGE, message: '휴식은 교대 시간 안이어야 합니다.' });
      return;
    }
    inside.push({ index, ...span });
  });
  inside.sort((left, right) => left.from - right.from);
  let coveredUntil = 0;
  for (const span of inside) {
    if (span.from < coveredUntil) {
      errors.push({ scope: 'field', field: `breaks[${span.index}].startTime`, code: ERROR_CODE.INVALID, message: '다른 휴식과 시간이 겹칩니다.' });
    }
    coveredUntil = Math.max(coveredUntil, span.to);
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
