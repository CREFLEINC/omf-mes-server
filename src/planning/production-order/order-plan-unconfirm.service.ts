import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import type { Prisma } from '@prisma/client';
import { SettledPlan } from '../../core/material-issue/carryover-settle';
import { lockEquipmentOccupancy } from '../../production/work-order/equipment-occupancy';
import { hasLiveInputs, hasLivePurges, startedByResultOnly, workOrdersWithResults } from '../../production/work-order/live-inputs';
import { WorkOrderCancelService } from '../../production/work-order/work-order-cancel.service';
import { PRODUCTION_ORDER_AUDIT_TARGET } from '../plan-proposal/proposal-audit';
import { isAutoWorkOrderPlant } from '../../app/policy/plant-policy-text';
import { localDate } from '../production-plan/plan-window';
import { isPlanCancelled } from '../production-plan/plan-quantity';
import { scopedPlantIds } from './production-order-scope';

function blocked(message: string): never {
  throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.INVALID, message }]);
}

/** 편성 수정이 취소할 수 있는 W/O 상태 — 배포는 투입 전까지다(사용자 결정 2026-12-16). 작업 시작 뒤는 작업 시작 취소를 먼저 한다. */
const UNCONFIRMABLE = ['PLANNED', 'RELEASED', 'CANCELLED'];
/** 편성 수정이 배포된 W/O 를 취소할 때 남기는 W/O 취소 사유. */
const PLAN_CHANGE_REASON = 'PLAN_CHANGE';

/** 편성 수정을 못 하는 까닭 — 계약 `ProductionOrder.unconfirmPlansBlock.code`. 여럿이면 이 순서에서 앞의 것이다. */
const UNCONFIRM_BLOCK_MESSAGES = {
  ORDER_CANCELLED: '취소된 ERP W/O 는 편성을 수정할 수 없습니다.',
  INTERNAL_ORDER_LINKED: '내부 오더와 연결된 ERP W/O 는 편성을 수정할 수 없습니다.',
  NO_CONFIRMED_PLAN: '편성을 수정할 확정 계획이 없습니다.',
  AUTO_CREATED_PLAN: '자동으로 세운 확정 계획이 있어 편성을 수정할 수 없습니다.',
  WORK_STARTED: '작업을 시작한 작업지시가 있어 편성을 수정할 수 없습니다. 작업 시작을 먼저 취소하세요.',
  MATERIAL_INPUT: '투입한 자재가 있어 편성을 수정할 수 없습니다. 투입을 먼저 취소하세요.',
  MATERIAL_PURGE: '퍼지 기록이 있어 편성을 수정할 수 없습니다. 퍼지를 먼저 취소하세요.',
  RESULT_RECORDED: '실적이 있는 작업지시가 있어 편성을 수정할 수 없습니다.',
  AUTO_WORK_ORDER_PLANT: '자동 작업지시 공장의 ERP W/O 는 편성을 수정할 수 없습니다.',
} as const;
export type UnconfirmBlockCode = keyof typeof UNCONFIRM_BLOCK_MESSAGES | 'PERMISSION_DENIED';
export interface UnconfirmBlock { code: UnconfirmBlockCode; message: string }

/**
 * 편성 수정을 못 하는 까닭 — 오더 상세(`unconfirmPlansBlock`)와 편성 수정의 400 이 같이 쓴다. 할 수 있으면 null.
 * `plans` 는 그 오더의 확정 계획(`livePlans` 로 거른 것), `works` 는 그 오더 계획들의 W/O 전부다.
 */
export async function unconfirmBlock(
  db: Pick<Prisma.TransactionClient, 'material_consumption' | 'material_purge' | 'production_result' | 'operation_policy' | 'work_order'>,
  order: { status_code: string; linked_internal_order_id: bigint | null; plant_id: bigint; plant: { timezone_code: string } },
  plans: readonly { created_automatically: boolean }[],
  works: readonly { id: bigint; status: string }[],
): Promise<UnconfirmBlock | null> {
  const code = await blockCodeOf(db, order, plans, works);
  return code === null ? null : { code, message: UNCONFIRM_BLOCK_MESSAGES[code] };
}

/**
 * W/O 가 모두 취소된 확정 계획은 뺀다 — 화면·수량·칸 판정이 이미 «취소된 계획»으로 보는 것(`isPlanCancelled`)을
 * 편성 수정만 확정 계획으로 세지 않게 한다(사용자 결정 2026-12-18). 남은 수량은 이미 돌아와 새 계획으로 세운다.
 */
export function livePlans<T extends { production_plan_id: bigint }>(plans: readonly T[], works: readonly { status: string; planId: bigint | null }[]): T[] {
  return plans.filter((plan) => !isPlanCancelled(works.filter((work) => work.planId === plan.production_plan_id).map((work) => work.status)));
}

async function blockCodeOf(
  db: Pick<Prisma.TransactionClient, 'material_consumption' | 'material_purge' | 'production_result' | 'operation_policy' | 'work_order'>,
  order: { status_code: string; linked_internal_order_id: bigint | null; plant_id: bigint; plant: { timezone_code: string } },
  plans: readonly { created_automatically: boolean }[],
  works: readonly { id: bigint; status: string }[],
): Promise<keyof typeof UNCONFIRM_BLOCK_MESSAGES | null> {
  if (order.status_code === 'CANCELLED') return 'ORDER_CANCELLED';
  if (order.linked_internal_order_id !== null) return 'INTERNAL_ORDER_LINKED';
  if (plans.length === 0) return 'NO_CONFIRMED_PLAN';
  if (plans.some((plan) => plan.created_automatically)) return 'AUTO_CREATED_PLAN';
  const byResult = await startedByResultOnly(db, works.map((work) => work.id));
  if (works.some((work) => !UNCONFIRMABLE.includes(work.status) && !byResult.has(work.id))) return 'WORK_STARTED';
  const released = works.filter((work) => work.status === 'RELEASED' || byResult.has(work.id)).map((work) => work.id);
  if (await hasLiveInputs(db, released)) return 'MATERIAL_INPUT';
  if (await hasLivePurges(db, released)) return 'MATERIAL_PURGE';
  if ((await workOrdersWithResults(db, released)).size > 0) return 'RESULT_RECORDED';
  if (await isAutoWorkOrderPlant(db, order.plant_id, localDate(new Date(), order.plant.timezone_code))) return 'AUTO_WORK_ORDER_PLANT';
  return null;
}

@Injectable()
export class OrderPlanUnconfirmService {
  constructor(private readonly cancels: WorkOrderCancelService) {}

  /** 커밋 «뒤» 할 일 — 취소한 배포 W/O 가 넘기기로 했던 자재를 받는 W/O 가 다시 집는다. 멱등 재전송이면 빈 것이다. */
  repickReceivers(settled: SettledPlan[], actor: number): Promise<void> {
    return this.cancels.repickReceivers(settled, actor);
  }

  async unconfirm(tx: Prisma.TransactionClient, id: number, actor: number, reasonInput: string, correlationId: string, settled: SettledPlan[]) {
    const reason = reasonInput.trim();
    if (!reason) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('reason', ERROR_CODE.REQUIRED, '확정 취소 사유를 입력하세요.')]);
    }
    const orderId = BigInt(id);
    await lockEquipmentOccupancy(tx, { productionOrderId: orderId });
    // 계획 수정·확정과 같은 잠금 순서다. 배포도 첫 단계에서 같은 설비 잠금을 얻는다.
    await tx.$queryRaw`SELECT production_plan_id FROM planning.production_plan
      WHERE production_order_id = ${orderId} ORDER BY production_plan_id FOR UPDATE`;
    await tx.$queryRaw`SELECT production_order_id FROM planning.production_order
      WHERE production_order_id = ${orderId} FOR UPDATE`;
    const scope = await scopedPlantIds(tx, actor);
    const order = await tx.production_order.findFirst({
      where: { production_order_id: orderId, ...(scope === null ? {} : { plant_id: { in: scope } }) },
      include: { plant: { select: { timezone_code: true } } },
    });
    if (!order) throw new NotFoundException('생산 오더를 찾을 수 없습니다.');
    const confirmed = await tx.production_plan.findMany({ where: { production_order_id: orderId, status_code: 'CONFIRMED' } });
    // W/O 잠금이 투입 등록(W/O FOR SHARE)과 줄을 세운다 — 잠근 뒤 센 투입이 마지막이다.
    const orders = await tx.$queryRaw<{ id: bigint; status: string; planId: bigint }[]>`
      SELECT w.work_order_id AS id, w.status_code AS status, w.production_plan_id AS "planId"
      FROM production.work_order w JOIN planning.production_plan p USING (production_plan_id)
      WHERE p.production_order_id = ${orderId}
      ORDER BY w.work_order_id FOR UPDATE OF w`;
    const plans = livePlans(confirmed, orders);
    const block = await unconfirmBlock(tx, order, plans, orders);
    if (block !== null) blocked(block.message);
    const planIds = plans.map((plan) => plan.production_plan_id);
    const mine = orders.filter((work) => planIds.includes(work.planId));
    const plannedIds = mine.filter((work) => work.status === 'PLANNED').map((work) => work.id);
    // 판정을 지난 진행 중 W/O 는 실적을 올렸다가 모두 취소한 것이다 — 배포 W/O 처럼 취소한다. 남기면 다시 확정할 때 W/O 가 두 벌이 된다.
    const releasedIds = mine.filter((work) => work.status !== 'PLANNED' && work.status !== 'CANCELLED').map((work) => work.id);
    const workIds = [...plannedIds, ...releasedIds];
    const now = new Date();
    const updated = { updated_by: BigInt(actor), updated_at: now, version_no: { increment: 1 } };
    await tx.work_order.updateMany({
      where: { work_order_id: { in: plannedIds } }, data: { ...updated, status_code: 'CANCELLED' },
    });
    // 배포된 W/O 는 W/O 취소와 같이 정리한다 — 출고 요청 · 피킹 · 이관 예정 · 미리 발행한 LOT.
    for (const workId of releasedIds) {
      settled.push(...await this.cancels.cancelWithin(tx, Number(workId), { reasonCode: PLAN_CHANGE_REASON }, actor));
    }
    await tx.production_plan.updateMany({
      where: { production_plan_id: { in: planIds } },
      data: { ...updated, status_code: 'DRAFT', confirmed_at: null, confirmed_by: null },
    });
    await tx.production_order.update({ where: { production_order_id: orderId }, data: updated });
    const result = { planCount: planIds.length, workOrderCount: workIds.length };
    await tx.audit_event.create({
      data: {
        occurred_at: now, target_type_code: PRODUCTION_ORDER_AUDIT_TARGET, target_id: orderId,
        event_type_code: 'UPDATE', performed_by: BigInt(actor), reason, correlation_id: correlationId,
        before_value: { planIds: planIds.map(String), workOrderIds: workIds.map(String) },
        after_value: { eventCode: 'PLAN_UNCONFIRMED', detail: result },
      },
    });
    return result;
  }
}
