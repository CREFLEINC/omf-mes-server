import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';

/**
 * 지울 작성중 계획에서 취소된 W/O 의 계획 연결을 비운다 — 확정 취소(`:unconfirm-plans`)가 W/O 를 CANCELLED 로 두고
 * 계획을 작성중으로 되돌려, 그 W/O 가 계획을 FK 로 가리킨 채 남는다(사용자 2026-12-02).
 * W/O 를 함께 지우지 않는다 — W/O 를 가리키는 표가 30개다. 연결을 비운 W/O 는 ERP W/O 를 잃는다(W/O 에 ERP W/O 칸이 없다).
 * 취소되지 않은 W/O 가 매달렸으면 지우지 않는다(작성중 계획에는 생기지 않는 경우).
 */
export async function detachCancelledWorkOrders(tx: Prisma.TransactionClient, planIds: readonly bigint[]): Promise<void> {
  const live = await tx.work_order.count({ where: { production_plan_id: { in: [...planIds] }, status_code: { not: 'CANCELLED' } } });
  if (live > 0) throw new ConflictException('user', '작업지시가 남아 있어 지울 수 없습니다.', { code: 'INVALID_STATE' });
  await tx.work_order.updateMany({
    where: { production_plan_id: { in: [...planIds] } },
    data: { production_plan_id: null, updated_at: new Date(), version_no: { increment: 1 } },
  });
}
