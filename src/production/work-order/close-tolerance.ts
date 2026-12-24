import { Prisma } from '@prisma/client';

import { PolicyCode } from '../../app/policy/operation-policy-rules';

/** 공장 정책 — W/O 마감에서 정상으로 볼 허용 범위 %(사용자 결정 2026-12-24). 정책이 없으면 0 이다. */
export const CLOSE_TOLERANCE_POLICY: PolicyCode = 'WORK_ORDER_CLOSE_TOLERANCE_PCT';

/**
 * 공장(`plantId` — SQL 식)의 허용 % — 오늘(공장 현지 날짜) 걸린 정책 가운데 늦게 시작한 것, 없으면 0.
 * 공장 전용 코드라 공장 축만 본다(`assertScope`). ⭐ 조회 · 마감 · 목록 거르기 · 조치 필요 판정이 이 조각 하나를 쓴다 — 갈리면 판정이 서로 다르다.
 */
export function closeTolerancePctSql(plantId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`COALESCE((SELECT pol.value_numeric FROM app.operation_policy pol JOIN mdm.plant tp ON tp.plant_id = pol.plant_id
      WHERE pol.policy_code = ${CLOSE_TOLERANCE_POLICY} AND pol.plant_id = ${plantId}
        AND pol.effective_from <= (now() AT TIME ZONE tp.timezone_code)::date
        AND (pol.effective_to IS NULL OR pol.effective_to >= (now() AT TIME ZONE tp.timezone_code)::date)
      ORDER BY pol.effective_from DESC, pol.operation_policy_id DESC LIMIT 1), 0)`;
}

/** W/O 별칭 `wo` 의 공장 — 라인의 공장, 라인이 없으면 계획의 ERP W/O 공장(`workOrderPlantWhere` 와 같은 순서). */
const WORK_ORDER_PLANT_SQL = Prisma.sql`COALESCE(
    (SELECT l.plant_id FROM mdm.production_line l WHERE l.production_line_id = wo.production_line_id),
    (SELECT po.plant_id FROM planning.production_plan pp JOIN planning.production_order po ON po.production_order_id = pp.production_order_id
      WHERE pp.production_plan_id = wo.production_plan_id))`;

/** W/O 별칭 `wo` 의 허용 %. */
export const WORK_ORDER_CLOSE_TOLERANCE_PCT_SQL = closeTolerancePctSql(WORK_ORDER_PLANT_SQL);

/** W/O 마다 허용 % — 물은 W/O 를 모두 담는다. */
export async function closeTolerancePctOf(db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  if (workOrderIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ work_order_id: bigint; close_tolerance_pct: Prisma.Decimal }[]>`
    SELECT wo.work_order_id, ${WORK_ORDER_CLOSE_TOLERANCE_PCT_SQL} AS close_tolerance_pct
      FROM production.work_order wo WHERE wo.work_order_id = ANY(${[...workOrderIds]}::bigint[])`;
  return new Map(rows.map((row) => [row.work_order_id, new Prisma.Decimal(row.close_tolerance_pct)]));
}

/** W/O 한 건의 허용 %. */
export async function closeTolerancePct(db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderId: bigint): Promise<Prisma.Decimal> {
  return (await closeTolerancePctOf(db, [workOrderId])).get(workOrderId) ?? new Prisma.Decimal(0);
}
