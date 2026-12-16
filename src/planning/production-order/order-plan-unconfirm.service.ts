import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import type { Prisma } from '@prisma/client';
import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { SettledPlan } from '../../core/material-issue/carryover-settle';
import { CONSUMPTION_STATUS } from '../../production/material-consumption/material-consumption.constants';
import { lockEquipmentOccupancy } from '../../production/work-order/equipment-occupancy';
import { WorkOrderCancelService } from '../../production/work-order/work-order-cancel.service';
import { PRODUCTION_ORDER_AUDIT_TARGET } from '../plan-proposal/proposal-audit';
import { isAutoWorkOrderPlant } from '../../app/policy/plant-policy-text';
import { localDate } from '../production-plan/plan-window';
import { scopedPlantIds } from './production-order-scope';

function blocked(message: string): never {
  throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.INVALID, message }]);
}

/** 편성 수정이 취소할 수 있는 W/O 상태 — 배포는 투입 전까지다(사용자 결정 2026-12-16). 작업 시작 뒤는 작업 시작 취소를 먼저 한다. */
const UNCONFIRMABLE = ['PLANNED', 'RELEASED', 'CANCELLED'];
/** 편성 수정이 배포된 W/O 를 취소할 때 남기는 W/O 취소 사유. */
const PLAN_CHANGE_REASON = 'PLAN_CHANGE';

/** 이 W/O 들 때문에 편성 수정을 못 하면 그 문구 — 오더 상세의 `canUnconfirmPlans` 와 확정 취소가 같이 쓴다. */
export async function workOrderBlock(
  db: Pick<Prisma.TransactionClient, 'material_consumption'>,
  works: readonly { id: bigint; status: string }[],
): Promise<string | null> {
  if (works.some((work) => !UNCONFIRMABLE.includes(work.status))) {
    return '작업을 시작한 작업지시가 있어 편성을 수정할 수 없습니다. 작업 시작을 먼저 취소하세요.';
  }
  const released = works.filter((work) => work.status === 'RELEASED').map((work) => work.id);
  if (released.length === 0) return null;
  const inputs = await db.material_consumption.count({
    where: { work_order_id: { in: released }, status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } },
  });
  return inputs > 0 ? '투입한 자재가 있어 편성을 수정할 수 없습니다. 투입을 먼저 취소하세요.' : null;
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
    await lockEquipmentOccupancy(tx);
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
    if (order.status_code === 'CANCELLED' || order.linked_internal_order_id !== null) {
      blocked('취소되었거나 이미 연결된 ERP 원본 오더는 확정을 취소할 수 없습니다.');
    }
    const plans = await tx.production_plan.findMany({ where: { production_order_id: orderId, status_code: 'CONFIRMED' } });
    if (plans.length === 0) blocked('확정 취소할 생산계획이 없습니다.');
    if (plans.some((plan) => plan.created_automatically) ||
        await isAutoWorkOrderPlant(tx, order.plant_id, localDate(new Date(), order.plant.timezone_code))) {
      blocked('자동 작업지시 처리 대상 오더는 확정을 취소할 수 없습니다.');
    }

    // W/O 잠금이 투입 등록(W/O FOR SHARE)과 줄을 세운다 — 잠근 뒤 센 투입이 마지막이다.
    const orders = await tx.$queryRaw<{ id: bigint; status: string; planId: bigint }[]>`
      SELECT w.work_order_id AS id, w.status_code AS status, w.production_plan_id AS "planId"
      FROM production.work_order w JOIN planning.production_plan p USING (production_plan_id)
      WHERE p.production_order_id = ${orderId}
      ORDER BY w.work_order_id FOR UPDATE OF w`;
    const block = await workOrderBlock(tx, orders);
    if (block !== null) blocked(block);
    const planIds = plans.map((plan) => plan.production_plan_id);
    const mine = orders.filter((work) => planIds.includes(work.planId));
    const plannedIds = mine.filter((work) => work.status === 'PLANNED').map((work) => work.id);
    const releasedIds = mine.filter((work) => work.status === 'RELEASED').map((work) => work.id);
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
