import { Prisma } from '@prisma/client';

import { day } from '../../common/master';
import { localDate } from '../../mdm/mold/mold-derivation';

/**
 * 오늘 유효한 확정 버전이 있는가(omf-all-around#475) — 없으면 입하·출하가 검사를 생략으로 남긴다(#366). 화면이 「생략된다」를
 * 알리는 데만 쓴다 — 설정을 막지 않는다(사용자 결정 2026-12-08). 「오늘」은 사용 중인 공장들의 현지 날짜이고, 모든 공장에서 유효해야 한다.
 */
export async function hasTodayConfirmedVersion(
  db: Prisma.TransactionClient,
  plan: Prisma.inspection_planWhereInput,
  now: Date = new Date(),
): Promise<boolean> {
  const zones = await db.plant.findMany({ where: { is_active: true }, select: { timezone_code: true }, distinct: ['timezone_code'] });
  const dates = [...new Set(zones.map((zone) => localDate(now, zone.timezone_code)))];
  for (const date of dates) {
    const at = day('businessDate', date);
    const found = await db.inspection_plan_version.findFirst({
      where: {
        status_code: 'CONFIRMED',
        effective_from: { lte: at },
        OR: [{ effective_to: null }, { effective_to: { gte: at } }],
        inspection_plan: { ...plan, is_active: true },
      },
      select: { inspection_plan_version_id: true },
    });
    if (found === null) return false;
  }
  return true;
}

/** 품목 전용 IQC 기준(사용 중) 가운데 오늘 유효한 확정 버전이 있는가. */
export function itemIqcReady(db: Prisma.TransactionClient, itemId: bigint | number): Promise<boolean> {
  return hasTodayConfirmedVersion(db, { item_id: BigInt(itemId), inspection_type_code: 'IQC' });
}
