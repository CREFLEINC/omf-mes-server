import { Prisma } from '@prisma/client';

import { OQC_REMOVAL_SPLIT_SOURCE, PRODUCT_SPLIT_SOURCES, SPLIT_RELATION, liveAllocatedSumSqlText, lotAdjustedQtySql, oqcExchangedQtySql } from '../../core/lot';

/**
 * 생산 LOT 라벨 수량 = LOT 수량(현재 배분 누계 — 정정 반영, 배분 행이 없으면 `initial_qty`) − 제품 분리로 떼어 낸 직속 자식 수량(피처 013 R-4).
 * 재고 조정·실사로 반영된 증감을 더한다(omf-all-around#458).
 * 생산 창고 OQC 가 빼고 채우고 준 수량을 더하고 뺀다 — 취소할 수 있어 분리 자식과 따로 센다.
 * 위치별이 아니라 LOT 하나의 값이다. 재고 합을 쓰지 않는다 — 출하·이동마다 라벨 숫자가 흔들린다.
 * ⛔ 008 부분 출고 자식(`GOODS_ISSUE_SPLIT`)은 빼지 않는다 — 원천이 `PRODUCT_SPLIT_SOURCES` 인 자식만.
 */
const SPLIT_SOURCES = PRODUCT_SPLIT_SOURCES.filter((code) => code !== OQC_REMOVAL_SPLIT_SOURCE);
const LIVE_SUM = liveAllocatedSumSqlText('l.lot_id');

export async function productionLotLabelQty(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, Prisma.Decimal>> {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<{ lot_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT l.lot_id,
           COALESCE(${Prisma.raw(LIVE_SUM)}, l.initial_qty)
           - COALESCE((SELECT SUM(r.relation_qty) FROM trace.lot_relation r JOIN trace.lot c ON c.lot_id = r.target_lot_id
                        WHERE r.source_lot_id = l.lot_id AND r.relation_type_code = ${SPLIT_RELATION}
                          AND c.source_type_code = ANY(${SPLIT_SOURCES}::text[])), 0)
           + ${oqcExchangedQtySql('l')}
           + ${lotAdjustedQtySql('l')} AS qty
      FROM trace.lot l WHERE l.lot_id = ANY(${ids}::bigint[])`;
  return new Map(rows.map((row) => [row.lot_id, new Prisma.Decimal(row.qty)]));
}
