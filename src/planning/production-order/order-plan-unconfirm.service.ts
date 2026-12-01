import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import type { Prisma } from '@prisma/client';
import { lockEquipmentOccupancy } from '../../production/work-order/equipment-occupancy';
import { PRODUCTION_ORDER_AUDIT_TARGET } from '../plan-proposal/proposal-audit';
import { isAutoWorkOrderPlant } from '../../app/policy/plant-policy-text';
import { localDate } from '../production-plan/plan-window';
import { scopedPlantIds } from './production-order-scope';

function blocked(message: string): never {
  throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.INVALID, message }]);
}

@Injectable()
export class OrderPlanUnconfirmService {
  async unconfirm(tx: Prisma.TransactionClient, id: number, actor: number, reasonInput: string, correlationId: string) {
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

    const orders = await tx.$queryRaw<{ id: bigint; status: string; releasedAt: Date | null; planId: bigint }[]>`
      SELECT w.work_order_id AS id, w.status_code AS status, w.released_at AS "releasedAt", w.production_plan_id AS "planId"
      FROM production.work_order w JOIN planning.production_plan p USING (production_plan_id)
      WHERE p.production_order_id = ${orderId}
      ORDER BY w.work_order_id FOR UPDATE OF w`;
    if (orders.some((work) => work.releasedAt !== null || !['PLANNED', 'CANCELLED'].includes(work.status))) {
      blocked('이미 배포된 작업지시가 있어 확정 취소할 수 없습니다. 작업지시 취소를 사용하세요.');
    }
    const planIds = plans.map((plan) => plan.production_plan_id);
    const workIds = orders.filter((work) => work.status === 'PLANNED' && planIds.includes(work.planId)).map((work) => work.id);
    const now = new Date();
    const updated = { updated_by: BigInt(actor), updated_at: now, version_no: { increment: 1 } };
    await tx.work_order.updateMany({
      where: { work_order_id: { in: workIds } }, data: { ...updated, status_code: 'CANCELLED' },
    });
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
