import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';

/**
 * 계획의 교대(사용자 2026-12-02) — 라인을 정한 계획은 교대를 정해야 하고, 라인이 없으면 교대도 없다.
 * 교대는 계획 공장(ERP W/O 의 공장)의 사용 중 교대여야 한다. `checkShift` 가 false 면 교대 자체는 다시 보지 않는다 —
 * 저장한 뒤 사용 중지된 교대를 그대로 둔 수정(전체 본문을 다시 보내는 화면)이 막히지 않는다.
 */
export async function assertPlanShift(
  client: Prisma.TransactionClient,
  plantId: bigint,
  plan: { lineId: bigint | null; shiftId: bigint | null },
  checkShift: boolean,
): Promise<void> {
  if (plan.lineId === null) {
    if (plan.shiftId !== null) throw one(field('plannedShiftId', ERROR_CODE.INVALID, '라인이 없는 계획에는 교대를 정할 수 없습니다.'));
    return;
  }
  if (plan.shiftId === null) throw one(field('plannedShiftId', ERROR_CODE.REQUIRED, '라인을 정한 계획은 교대를 정해야 합니다.'));
  if (!checkShift) return;
  const shift = await client.shift.findFirst({ where: { shift_id: plan.shiftId, plant_id: plantId, is_active: true }, select: { shift_id: true } });
  if (shift === null) throw one(field('plannedShiftId', ERROR_CODE.INVALID, '이 공장의 사용 중인 교대가 아닙니다.'));
}

/** 공장의 첫 교대 — 사용 중이고 시작 시각이 가장 이른 것. 교대를 모르는 라인 계획(옛 계획 이관 · 계획 제안)에 넣는 값이다. */
export async function firstShiftIdOf(client: Prisma.TransactionClient, plantId: bigint): Promise<bigint | null> {
  const shift = await client.shift.findFirst({
    where: { plant_id: plantId, is_active: true }, orderBy: [{ start_time: 'asc' }, { shift_id: 'asc' }], select: { shift_id: true },
  });
  return shift?.shift_id ?? null;
}
