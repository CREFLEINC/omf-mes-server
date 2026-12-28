import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../common/errors';
import { compareSequence, lockSlot, slotPlans } from './plan-slot';
import { planScopeWhere } from './production-plan.service';
import { ProductionPlanView, planViews } from './production-plan-view';

/** 계약 `ProductionPlanReorder`. */
export interface ProductionPlanReorder {
  plannedLineId: number;
  planDate: string;
  plannedShiftId: number;
  /** 그 라인·계획일·교대의 살아 있는 계획 전부 — 만드는 순서대로. */
  productionPlanIds: number[];
}

/**
 * 한 라인·계획일·교대의 순서를 본문 차례로 1번부터 다시 매긴다(사용자 결정 2026-12-29). 확정·진행 중인 계획도 옮긴다 — 현장이 바꾼 차례를 적는 일이다.
 * 번호가 바뀐 계획만 판을 올린다 — 순서는 계획 밀기가 미는 대상을 바꾸므로, 미리 본 밀기가 옛 순서로 저장되면 안 된다.
 * ⛔ 계획 행을 id 순으로 먼저 잠그고 칸 자물쇠를 잡는다 — 계획 수정이 그 차례라 거꾸로 잡으면 서로 기다린다.
 */
export async function reorderPlans(
  tx: Prisma.TransactionClient,
  body: ProductionPlanReorder,
  scope: bigint[] | null,
  actorId: number | undefined,
): Promise<{ items: ProductionPlanView[] }> {
  const ids = body.productionPlanIds.map(BigInt);
  const visible = await tx.production_plan.count({ where: { production_plan_id: { in: ids }, ...planScopeWhere(scope) } });
  if (visible !== ids.length) throw one(field('productionPlanIds', ERROR_CODE.INVALID, '없는 생산계획이 있습니다.'));

  await tx.$queryRaw`SELECT 1 FROM planning.production_plan WHERE production_plan_id = ANY(${ids}::bigint[]) ORDER BY production_plan_id FOR UPDATE`;
  const slot = { lineId: BigInt(body.plannedLineId), planDate: new Date(`${body.planDate}T00:00:00.000Z`), shiftId: BigInt(body.plannedShiftId) };
  await lockSlot(tx, slot);
  const current = new Map((await slotPlans(tx, slot, [])).map((plan) => [plan.production_plan_id, plan]));
  if (current.size !== ids.length || !ids.every((id) => current.has(id))) {
    throw new ConflictException('user', '그사이 이 라인·날짜·교대의 계획이 바뀌었습니다. 다시 불러온 뒤 순서를 바꾸세요.', { code: 'VERSION_CONFLICT' });
  }
  for (const [index, id] of ids.entries()) {
    if (current.get(id)?.line_sequence_no === index + 1) continue;
    await tx.production_plan.update({
      where: { production_plan_id: id },
      data: { line_sequence_no: index + 1, updated_by: actorId ?? null, version_no: { increment: 1 } },
    });
  }
  const rows = await tx.production_plan.findMany({ where: { production_plan_id: { in: ids } } });
  return { items: await planViews(tx, rows.sort(compareSequence)) };
}
