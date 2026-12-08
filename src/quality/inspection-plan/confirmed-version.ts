import { Prisma } from '@prisma/client';

import { inspectionPlanMissing } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../mdm/mold/mold-derivation';

/**
 * 품목 전용 IQC 기준에 오늘 유효한 확정 버전이 있는가(omf-all-around#475) — 없으면 입하가 검사를 생략으로 남긴다(#366).
 * 판정은 입하·출하가 쓰는 `inspectionPlanMissing` 그대로다(「유효한 버전」의 답을 둘로 만들지 않는다). 화면이 「생략된다」를
 * 알리는 데만 쓰고 설정은 막지 않는다(사용자 결정 2026-12-08). 「오늘」은 사용 중인 공장들의 현지 날짜이고, 모든 공장에서 있어야 참이다.
 */
export async function itemIqcReady(db: Prisma.TransactionClient, itemId: bigint | number, now: Date = new Date()): Promise<boolean> {
  const zones = await db.plant.findMany({ where: { is_active: true }, select: { timezone_code: true }, distinct: ['timezone_code'] });
  for (const date of new Set(zones.map((zone) => localDate(now, zone.timezone_code)))) {
    if (await inspectionPlanMissing(db, 'IQC', Number(itemId), date)) return false;
  }
  return true;
}
