import { Prisma } from '@prisma/client';

import { WORK_ORDER_LOT_SOURCE } from './lot-source';

/**
 * 생산 실적 → LOT 배분의 «현재» 규칙. 정정은 원본을 고치지 않고 정정본을 덧붙이며 정정본의 배분 행(0 포함)을 새로 쓴다.
 * 그래서 한 정정 체인에서 센 배분은 «배분 행을 가진 가장 늦은 실적»의 것뿐이다 — 보통은 잎(아무도 정정하지 않은 실적)이고,
 * 배분 행 없이 남은 옛 정정본만 가장 가까운 조상의 배분으로 읽힌다.
 * ⭐ LOT 수량·라벨 수량·반제품 산출·LOT 완료 판정·계보·최종 마감 매칭이 모두 이 규칙을 쓴다 — 갈리면 화면마다 다른 수량이 나온다.
 */

/**
 * 원시 SQL 술어 — 배분 행 `alias`(production_result_lot_allocation 의 별칭 · 코드 상수만)가 현재 배분인가.
 * 정정 체인을 아래로 따라가 배분 행을 가진 실적이 하나라도 있으면 이 행은 대체됐다.
 */
export function liveAllocationSqlText(alias: string): string {
  return `NOT EXISTS (
      WITH RECURSIVE later(id) AS (
        SELECT c.production_result_id FROM production.production_result c
         WHERE c.corrects_production_result_id = ${alias}.production_result_id
        UNION ALL
        SELECT c.production_result_id FROM production.production_result c JOIN later ON c.corrects_production_result_id = later.id
      )
      SELECT 1 FROM later JOIN production.production_result_lot_allocation lx ON lx.production_result_id = later.id)`;
}

/** LOT `lotRef`(SQL 열 이름 — 상수만)의 현재 배분 합 부분 질의. 배분이 없으면 NULL 이다. */
export function liveAllocatedSumSqlText(lotRef: string): string {
  return `(SELECT SUM(la.allocated_qty) FROM production.production_result_lot_allocation la
            WHERE la.lot_id = ${lotRef} AND ${liveAllocationSqlText('la')})`;
}

/** 생산 LOT 의 만든 수량 — 현재 배분 합, 배분 행이 없으면 처음 수량(라벨 수량과 같은 규칙). 나눈 LOT·자재 LOT 은 처음 수량이다. `lot` 은 LOT 별칭이다. */
export function madeQtySqlText(lot: string): string {
  return `CASE WHEN ${lot}.source_type_code = '${WORK_ORDER_LOT_SOURCE}' THEN COALESCE(${liveAllocatedSumSqlText(`${lot}.lot_id`)}, ${lot}.initial_qty) ELSE ${lot}.initial_qty END`;
}

/** LOT 별 현재 배분 합. 배분 행이 없는 LOT 은 키가 없다(0 행만 있는 LOT 은 0 이다). */
export async function liveAllocatedQty(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, Prisma.Decimal>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ lot_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT a.lot_id, SUM(a.allocated_qty) AS qty
      FROM production.production_result_lot_allocation a
     WHERE a.lot_id = ANY(${[...new Set(lotIds)]}::bigint[]) AND ${Prisma.raw(liveAllocationSqlText('a'))}
     GROUP BY a.lot_id`;
  return new Map(rows.map((row) => [row.lot_id, new Prisma.Decimal(row.qty)]));
}

/** 메모리 판 — 실적 행들(한 W/O 의 전부)을 이미 읽은 자리가 쓴다. */
export interface ChainRow {
  production_result_id: bigint;
  corrects_production_result_id: bigint | null;
  production_result_lot_allocation: readonly unknown[];
}

/** `row` 와 그 조상 중 배분 행을 가진 가장 가까운 실적. 없으면 undefined. */
export function allocationOrigin<T extends ChainRow>(row: T, byId: ReadonlyMap<bigint, T>): T | undefined {
  let origin: T | undefined = row;
  while (origin !== undefined && origin.production_result_lot_allocation.length === 0 && origin.corrects_production_result_id !== null) {
    origin = byId.get(origin.corrects_production_result_id);
  }
  return origin?.production_result_lot_allocation.length === 0 ? undefined : origin;
}
