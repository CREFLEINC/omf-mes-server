import { Prisma } from '@prisma/client';

/**
 * 추적 시스템 연동 W/O 인가 — 연동이 사람 없이 세운 계획(`production_plan.created_automatically`)의 W/O(피처 020 R-3).
 * 연동 W/O 는 자동 러너(AUTO)로 마무리될 수도 있어(017 T057) 최종 마감 방식이 아니라 이 속성으로 가른다.
 * 마감(연동 W/O 는 판정 없이 마감)·최종 마감 대조(연동 W/O 는 대조 안 함 · FR-017)가 같은 판정을 쓴다.
 */
export async function isTrackingSystemWorkOrder(db: Pick<Prisma.TransactionClient, 'work_order'>, workOrderId: bigint): Promise<boolean> {
  const row = await db.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: { production_plan: { select: { created_automatically: true } } },
  });
  return row?.production_plan?.created_automatically === true;
}
