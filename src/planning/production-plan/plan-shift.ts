import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { MES_MANAGED_OPERATION } from '../../core/work-order/mes-managed';
import { shiftsForProcessTypesWhere } from '../../mdm/shift/shift-process-type';

/**
 * 계획의 교대(사용자 2026-12-02) — 라인을 정한 계획은 교대를 정해야 하고, 라인이 없으면 교대도 없다.
 * 교대는 계획 공장(ERP W/O 의 공장)의 사용 중 교대이고, 계획 Routing 의 MES 관리 공정들에 쓰는 교대여야 한다(사용자 결정 2026-12-16 —
 * 그 공정 유형의 교대가 있으면 그것만, 없으면 공통 교대). `checkShift` 가 false 면 교대 자체는 다시 보지 않는다 —
 * 저장한 뒤 사용 중지되거나 유형이 바뀐 교대를 그대로 둔 수정(전체 본문을 다시 보내는 화면)이 막히지 않는다.
 */
export async function assertPlanShift(
  client: Prisma.TransactionClient,
  plantId: bigint,
  plan: { lineId: bigint | null; shiftId: bigint | null; routingId: bigint },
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
  const operations = await client.routing_operation.findMany({
    where: { routing_id: plan.routingId, ...MES_MANAGED_OPERATION }, select: { process: { select: { process_type_code: true } } },
  });
  const usable = await client.shift.count({
    where: { shift_id: plan.shiftId, ...shiftsForProcessTypesWhere(operations.map((operation) => operation.process.process_type_code)) },
  });
  if (usable === 0) throw one(field('plannedShiftId', ERROR_CODE.INVALID, '이 계획의 공정에 쓰는 교대가 아닙니다 — 그 공정 유형의 교대를 고르세요.'));
}
