import { Prisma } from '@prisma/client';

import { REWORK_TYPE } from './material-issue';

/** 메모리에서 `isTrackingWorkOrder` 로 가를 때 읽는 칸. */
export const TRACKING_FACTS_SELECT = {
  work_order_type_code: true, production_plan: { select: { created_automatically: true } },
} satisfies Prisma.work_orderSelect;
type TrackingFacts = Prisma.work_orderGetPayload<{ select: typeof TRACKING_FACTS_SELECT }>;

/**
 * 추적 시스템 연동 W/O 인가 — 연동이 사람 없이 세운 계획(`production_plan.created_automatically`)의 W/O(피처 020 R-3).
 * 연동 W/O 는 자동 러너(AUTO)로 마무리될 수도 있어(017 T057) 최종 마감 방식이 아니라 이 속성으로 가른다.
 * 마감(연동 W/O 는 판정 없이 마감)·최종 마감 대조(연동 W/O 는 대조 안 함 · FR-017)가 같은 판정을 쓴다.
 * ⭐ 재작업 W/O 는 아니다 — 원래 W/O 의 계획을 물려받을 뿐 POP·관리웹에서 실적을 올리고 마감한다.
 */
export const isTrackingWorkOrder = (row: TrackingFacts): boolean =>
  row.work_order_type_code !== REWORK_TYPE && row.production_plan?.created_automatically === true;

/** `isTrackingWorkOrder` 와 같은 뜻의 목록 조건. */
export const TRACKING_WORK_ORDER = {
  work_order_type_code: { not: REWORK_TYPE }, production_plan: { created_automatically: true },
} satisfies Prisma.work_orderWhereInput;

export async function isTrackingSystemWorkOrder(db: Pick<Prisma.TransactionClient, 'work_order'>, workOrderId: bigint): Promise<boolean> {
  const row = await db.work_order.findUnique({ where: { work_order_id: workOrderId }, select: TRACKING_FACTS_SELECT });
  return row !== null && isTrackingWorkOrder(row);
}
