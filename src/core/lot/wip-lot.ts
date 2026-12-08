import { Prisma } from '@prisma/client';

import { STOCK_DIRECT_REGISTRATION_SOURCE } from './lot-source';
import { liveAllocatedSumSqlText } from './result-allocation';
import { countedConsumptionSql } from './counted-consumption';

/** 옛 자동 연결(피처 017 `WIP_CHAIN`) 계보의 매칭 방식 — 그 `material_qty` 가 반제품 LOT 의 투입으로 센다(018 FR-007). */
const WIP_CHAIN_METHOD = 'FINAL_CLOSE_WIP_CHAIN';

/** 반제품 LOT 하나의 수량 넷(피처 016 R-3 · 018 R-1). 원장 없이 실적·투입·옛 자동 연결·조정에서 센다(FR-003). */
export interface WipQuantity {
  /**
   * 그 LOT 에 배분된 실적 양품 합 — LOT 진척(`:complete`·`withProgress`)과 같은 셈이다. 재고 직접 등록 반제품은 실적이 없어
   * 등록 수량(`initial_qty`)을 이 자리에 더한다(omf-all-around#376).
   */
  produced: Prisma.Decimal;
  /** 그 LOT 의 투입 합 — 정정된 원 투입은 빼고 정정 투입을 넣는다. 길(스캔·목록·관리자 확인·길 없음)은 가리지 않는다. */
  consumed: Prisma.Decimal;
  /** 옛 자동 연결 — 018 배포 전·연동 W/O 의 최종 마감이 이 LOT 을 이은 계보 양(`material_qty`) 합. */
  chained: Prisma.Decimal;
  /** 반제품 조정 합 — 부호 그대로(줄이기 음수). */
  adjusted: Prisma.Decimal;
}

/**
 * 남은 수량 = 실적 − 투입 − 옛 자동 연결 + 조정, 0 아래로 내려가지 않는다(018 FR-001).
 * ⛔ `initial_qty` 가 아니다 — 슬롯 계획 수량이라 실적과 다르다(재고 직접 등록만 등록 수량이 실적 자리). 반제품은 원장을 지나지 않는다.
 */
export function wipRemaining(quantity: WipQuantity): Prisma.Decimal {
  const remaining = quantity.produced.minus(quantity.consumed).minus(quantity.chained).plus(quantity.adjusted);
  return remaining.isNegative() ? new Prisma.Decimal(0) : remaining;
}

/**
 * 반제품 LOT `lotRef`(SQL 열 이름 — 상수만, 요청 값 금지) 하나의 넷과 `remaining` — LATERAL 로 붙여 쓰는 한 조각(R-1). 투입 막기·LOT 조회·
 * W-03-01 목록(원시 SQL 문자열)·후보 목록·옛 자동 연결 상한이 모두 이 조각을 쓴다 — 셈이 두 곳에 흩어지지 않게. 파라미터가 없다.
 */
export function wipQuantitySqlText(lotRef: string): string {
  return `SELECT w.produced, w.consumed, w.chained, w.adjusted,
           GREATEST(0, w.produced - w.consumed - w.chained + w.adjusted) AS remaining
      FROM (SELECT
        COALESCE(${liveAllocatedSumSqlText(lotRef)}, 0)
          + COALESCE((SELECT d.initial_qty FROM trace.lot d
                       WHERE d.lot_id = ${lotRef} AND d.source_type_code = '${STOCK_DIRECT_REGISTRATION_SOURCE}'), 0) AS produced,
        COALESCE((SELECT SUM(mc.input_qty) FROM production.material_consumption mc
                   WHERE mc.lot_id = ${lotRef}
                     AND NOT EXISTS (SELECT 1 FROM production.material_consumption cx
                                      WHERE cx.corrects_consumption_id = mc.material_consumption_id)
                     AND ${countedConsumptionSql('mc')}), 0) AS consumed,
        COALESCE((SELECT SUM(r.material_qty) FROM trace.lot_relation r
                   WHERE r.source_lot_id = ${lotRef} AND r.allocation_method_code = '${WIP_CHAIN_METHOD}'), 0) AS chained,
        COALESCE((SELECT SUM(j.adjust_qty) FROM production.wip_lot_adjustment j WHERE j.lot_id = ${lotRef}), 0) AS adjusted) w`;
}

/** `wipQuantitySqlText` 의 Prisma 판 — `lotId` 는 열 참조(`Prisma.sql\`l.lot_id\``)만 받는다. */
export function wipQuantitySql(lotId: Prisma.Sql): Prisma.Sql {
  return Prisma.raw(wipQuantitySqlText(lotId.sql));
}

/** LOT 들의 수량 넷을 한 번에 — 투입 등록(잠금 안 재계산)과 LOT 조회가 같은 셈을 쓴다. 없는 LOT 은 키가 없다. */
export async function wipQuantities(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  lotIds: readonly bigint[],
): Promise<Map<bigint, WipQuantity>> {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return new Map();
  type Row = { lot_id: bigint; produced: Prisma.Decimal.Value; consumed: Prisma.Decimal.Value; chained: Prisma.Decimal.Value; adjusted: Prisma.Decimal.Value };
  const rows = await db.$queryRaw<Row[]>`
    SELECT l.lot_id, q.produced, q.consumed, q.chained, q.adjusted
      FROM trace.lot l CROSS JOIN LATERAL (${wipQuantitySql(Prisma.sql`l.lot_id`)}) q
     WHERE l.lot_id = ANY(${ids}::bigint[])`;
  return new Map(rows.map((row) => [row.lot_id, {
    produced: new Prisma.Decimal(row.produced), consumed: new Prisma.Decimal(row.consumed),
    chained: new Prisma.Decimal(row.chained), adjusted: new Prisma.Decimal(row.adjusted),
  }]));
}

/** 없는 LOT 의 넷 — 모두 0. */
export const NO_WIP_QUANTITY: WipQuantity = {
  produced: new Prisma.Decimal(0), consumed: new Prisma.Decimal(0), chained: new Prisma.Decimal(0), adjusted: new Prisma.Decimal(0),
};
