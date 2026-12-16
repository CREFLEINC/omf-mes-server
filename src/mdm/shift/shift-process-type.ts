import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { shiftTimeOf } from '../../core/calendar/shift-crossing';

/**
 * 공정 유형에 쓰는 교대(사용자 결정 2026-12-16) — 그 유형의 사용 중 교대가 공장에 하나라도 있으면 그 유형만, 없으면 공통 교대(유형 없음).
 * 공장마다 따로 판정한다. 유형 교대가 있을 때 공통 교대를 섞으면 시간이 겹쳐 작업 세션 교대가 앞선 쪽으로 들어간다.
 */
function shiftsForProcessTypeWhere(processTypeCode: string): Prisma.shiftWhereInput {
  return {
    OR: [
      { process_type_code: processTypeCode },
      { process_type_code: null, plant: { shift: { none: { process_type_code: processTypeCode, is_active: true } } } },
    ],
  };
}

/**
 * 공정 유형 여럿(단말의 공정들 · 계획의 공정들)에 쓰는 교대 — 유형마다 위 규칙으로 고른 것을 합친다.
 * 유형이 없으면(공정을 모르는 곳) 조건을 걸지 않는다 — 공장 교대 전부다.
 */
export function shiftsForProcessTypesWhere(processTypeCodes: readonly string[]): Prisma.shiftWhereInput {
  const codes = [...new Set(processTypeCodes)];
  return codes.length === 0 ? {} : { OR: codes.map(shiftsForProcessTypeWhere) };
}

/** 한 공장의 사용 중 교대에서 고른다 — `shiftsForProcessTypesWhere` 와 같은 규칙을 이미 읽은 행에 쓴다. 차례는 그대로 둔다. */
export function shiftsForProcessTypes<T extends { process_type_code: string | null }>(plantShifts: readonly T[], processTypeCodes: readonly string[]): T[] {
  if (processTypeCodes.length === 0) return [...plantShifts];
  const typed = new Set(plantShifts.flatMap((shift) => (shift.process_type_code === null ? [] : [shift.process_type_code])));
  const wanted = new Set(processTypeCodes);
  const commonWanted = processTypeCodes.some((code) => !typed.has(code));
  return plantShifts.filter((shift) => (shift.process_type_code === null ? commonWanted : wanted.has(shift.process_type_code)));
}

const DAY_SECONDS = 24 * 60 * 60;

function seconds(time: string): number {
  const [hours, minutes, secs] = time.split(':').map(Number);
  return hours * 3600 + minutes * 60 + secs;
}

/** 하루 안의 반열림 구간들 — 자정을 넘으면 둘로 나눈다. */
function spans(startTime: string, endTime: string): [number, number][] {
  const start = seconds(startTime);
  const end = seconds(endTime);
  return start < end ? [[start, end]] : [[start, DAY_SECONDS], [0, end]];
}

/** 두 교대가 하루 중 같은 시각을 덮는가. 맞닿기만 하면(20:00 끝 · 20:00 시작) 겹침이 아니다. */
export function shiftTimesOverlap(a: { startTime: string; endTime: string }, b: { startTime: string; endTime: string }): boolean {
  return spans(a.startTime, a.endTime).some(([aStart, aEnd]) =>
    spans(b.startTime, b.endTime).some(([bStart, bEnd]) => Math.max(aStart, bStart) < Math.min(aEnd, bEnd)),
  );
}

/**
 * 같은 공장 · 같은 유형(공통끼리 포함)의 사용 중 교대끼리 시간이 겹치면 400 — 겹치면 시각 하나에 교대가 둘이 된다.
 * 공통과 유형 교대는 겹쳐도 된다(유형 교대가 있으면 그 공정에 공통 교대를 쓰지 않는다). 저장한 «뒤» 같은 트랜잭션에서 부른다 —
 * 코드 중복(UNIQUE_VIOLATION)이 먼저 나고, 자기 행은 id 로 뺀다.
 */
export async function assertNoShiftOverlap(tx: Prisma.TransactionClient, shiftId: bigint): Promise<void> {
  const self = await tx.shift.findUniqueOrThrow({
    where: { shift_id: shiftId },
    select: { plant_id: true, process_type_code: true, start_time: true, end_time: true, is_active: true },
  });
  if (!self.is_active) return;
  const others = await tx.shift.findMany({
    where: { plant_id: self.plant_id, process_type_code: self.process_type_code, is_active: true, shift_id: { not: shiftId } },
    orderBy: { start_time: 'asc' },
    select: { shift_code: true, shift_name: true, start_time: true, end_time: true },
  });
  const own = { startTime: shiftTimeOf(self.start_time), endTime: shiftTimeOf(self.end_time) };
  const clash = others.find((other) => shiftTimesOverlap(own, { startTime: shiftTimeOf(other.start_time), endTime: shiftTimeOf(other.end_time) }));
  if (clash === undefined) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    field('startTime', ERROR_CODE.INVALID, `같은 공정 유형의 사용 중인 교대 ${clash.shift_code}(${clash.shift_name})와 시간이 겹칩니다.`),
  ]);
}
