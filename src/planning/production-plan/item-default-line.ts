import { Prisma } from '@prisma/client';

import { pairKey } from './resource-assign';

/**
 * 공장·품목의 기본 생산라인(품목-생산라인 연결). 연결과 라인이 모두 사용 중인 것만 — 없으면 키가 없다.
 * W/O 라인은 계획 라인 → 이것 → 설비 라인 순으로 정한다(클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21).
 * 조립 라인은 설비가 없어 설비 라인으로는 라인이 서지 않는다.
 */
export async function readItemDefaultLines(
  db: Pick<Prisma.TransactionClient, 'item_production_line'>,
  pairs: readonly { plantId: bigint; itemId: bigint }[],
): Promise<Map<string, bigint>> {
  if (pairs.length === 0) return new Map();
  const rows = await db.item_production_line.findMany({
    where: {
      is_default: true,
      is_active: true,
      production_line: { is_active: true },
      OR: pairs.map((pair) => ({ plant_id: pair.plantId, item_id: pair.itemId })),
    },
    select: { plant_id: true, item_id: true, production_line_id: true },
  });
  return new Map(rows.map((row) => [pairKey(row.plant_id, row.item_id), row.production_line_id]));
}
