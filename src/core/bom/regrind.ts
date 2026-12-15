import { Prisma } from '@prisma/client';

/**
 * 레진 재생재(사용자 결정 2026-12-15·16) — ERP 가 재생재를 «신재 코드 + S» 로 따로 둔다(040101-00046 → 040101-00046S).
 * 재생재는 BOM 에 없고 신재 BOM 줄을 대신한다. 짝은 코드로만 찾는다 — 둘 다 사용 중이고 기본 단위가 같아야 짝이다
 * (단위가 다르면 신재 줄 수량에 그대로 더할 수 없다).
 */
export const REGRIND_SUFFIX = 'S';
/** 재생재는 신재 필요량의 이 % 까지 — 서버 상수(사용자 결정 2026-12-16). */
export const REGRIND_MAX_PCT = 90;

/** 신재 품목들의 재생재 — 재생재 id → 신재 id. */
export async function regrindOf(db: Prisma.TransactionClient, virginItemIds: readonly bigint[]): Promise<Map<bigint, bigint>> {
  if (virginItemIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ regrind_id: bigint; virgin_id: bigint }[]>`
    SELECT r.item_id AS regrind_id, v.item_id AS virgin_id
      FROM mdm.item v JOIN mdm.item r ON r.item_code = v.item_code || ${REGRIND_SUFFIX}
     WHERE v.item_id = ANY(${[...new Set(virginItemIds)]}::bigint[])
       AND v.is_active AND r.is_active AND r.base_uom_id = v.base_uom_id`;
  return new Map(rows.map((row) => [row.regrind_id, row.virgin_id]));
}

/** 재생재 상한 = 신재 필요량 × % — 끝수를 자르지 않는다(넘는지만 본다). */
export function regrindLimit(requiredQty: Prisma.Decimal): Prisma.Decimal {
  return requiredQty.times(REGRIND_MAX_PCT).dividedBy(100);
}
