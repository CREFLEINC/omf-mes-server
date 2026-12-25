import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

const CANCELLED = 'CANCELLED';
const PROCEED = 'PROCEED';
const CANCELLED_ORDER_MESSAGE =
  '취소된 ERP W/O 입니다. 그대로 생산하려면 「ERP W/O 변경 관리자 확인」 화면에서 「기존 작업지시 유지」를 고르세요.';

/**
 * ERP 가 취소한 ERP W/O 로는 새로 생산하지 않는다(사용자 결정 2026-12-25) — 계획 확정과 배포가 함께 부른다. 이미 배포한 W/O 는 그대로 둔다.
 * 관리자가 취소를 보고 「기존 작업지시 유지」로 정했으면 받는다. ERP 가 그 뒤에 다시 보냈으면 그 판정은 옛것이라 다시 정해야 한다.
 */
export async function assertOrderNotCancelled(db: Prisma.TransactionClient, productionOrderId: bigint): Promise<void> {
  const order = await db.production_order.findUniqueOrThrow({
    where: { production_order_id: productionOrderId }, select: { status_code: true, last_change_received_at: true },
  });
  if (order.status_code !== CANCELLED) return;
  // 수신 시각이 같은지로 짝짓지 않는다 — 확인 행의 `received_at` 은 밀리초까지만 담겨 원래 값과 어긋난다.
  const decided = await db.production_order_acknowledgement.findFirst({
    where: { production_order_id: productionOrderId, acknowledged_at: order.last_change_received_at === null ? { not: null } : { gte: order.last_change_received_at } },
    orderBy: { acknowledged_at: 'desc' }, select: { acknowledge_decision_code: true },
  });
  if (decided?.acknowledge_decision_code === PROCEED) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: CANCELLED_ORDER_MESSAGE }]);
}
