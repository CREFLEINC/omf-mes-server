/**
 * 품목 전용 검사 기준 시험 도우미.
 *
 * ⭐ #366(4e0ff033 · 서버 #1170)부터 그날 유효한 품목 전용 기준(확정 버전)이 없는 품목은 「수입검사 대상」이어도 검사를 생략한다
 *   (IQC 요청 SKIPPED · PQC 의뢰 SKIPPED). 그 전에는 기준이 없어도 검사가 섰다. 검사가 «서야» 하는 시험은 품목마다 이 기준을 먼저 세운다.
 *   기준은 전수(FULL)·매 LOT 이라 대상 수량은 받은 양 그대로다 — 기준이 없던 때와 같다.
 */
import type { Prisma } from '@prisma/client';

import type { PrismaService } from '../../src/prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

/** 품목 전용 기준 하나 + 확정 버전 1(2000-01-01 부터) — 기준 id 를 돌려준다. `planCode` 는 스위트 접두어로 시작하게 준다. */
export async function createItemInspectionPlan(
  prisma: Db, itemId: bigint, planCode: string, inspectionTypeCode: 'IQC' | 'PQC' | 'OQC' = 'IQC',
): Promise<bigint> {
  const plan = await prisma.inspection_plan.create({
    data: { inspection_plan_code: planCode, inspection_plan_name: planCode, inspection_type_code: inspectionTypeCode, item_id: itemId },
  });
  await prisma.inspection_plan_version.create({
    data: {
      inspection_plan_id: plan.inspection_plan_id, plan_version: 1, effective_from: new Date('2000-01-01T00:00:00.000Z'),
      sampling_method_code: 'FULL', inspection_frequency_code: 'EVERY_LOT', status_code: 'CONFIRMED',
    },
  });
  return plan.inspection_plan_id;
}

/**
 * 품목들에 걸린 검사 기준(버전 포함)을 지운다. ⚠ 그 버전을 가리키는 검사 요청·결과를 먼저 지운 뒤, 품목보다 먼저 부른다.
 */
export async function deleteItemInspectionPlans(prisma: Db, item: Prisma.itemWhereInput): Promise<void> {
  await prisma.inspection_plan_version.deleteMany({ where: { inspection_plan: { item } } });
  await prisma.inspection_plan.deleteMany({ where: { item } });
}
