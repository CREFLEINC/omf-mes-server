import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

/**
 * ERP W/O 의 계획 수량 정의 — 이 파일이 한 곳이다.
 *  - 확정 계획량: 확정 계획 가운데 W/O 가 모두 취소되지 않은 것의 수량 합. 취소는 그 계획에서 전개한 W/O 가 하나 이상이고 전부
 *    CANCELLED 인 경우다(W/O 가 하나도 없으면 취소가 아니다). 이월 잔량은 뺀다 — 그만큼 다시 편성한다(사용자 결정 2026-12-21).
 *    같은 ERP W/O 의 초과 생산은 이월 잔량 합에서 먼저 메운다(0 까지만 · 사용자 결정 2026-12-22).
 *  - 이월 잔량: 마지막 공정 W/O(재작업 제외)가 이월로 마감됐을 때 지시수량 − 양품. 계획 수량을 넘지 않는다.
 *    재작업 W/O 의 양품은 세지 않는다 — ERP 생산입고(`production-receipt.send.ts`)와 같은 기준이다.
 *  - 초과 생산: 마지막 공정 W/O(재작업 제외)가 이월 없이 마감됐을 때 양품 − 지시수량. 마감 전 W/O 는 세지 않는다 — 수량이 아직 바뀐다.
 *  - 작성 수량: 작성중 계획 수량 합.
 *  - 잔량: 오더량 − 확정 계획량 − 작성 수량. 초과 계획이 이미 있으면 음수다.
 * ⛔ 정의를 바꾸면 아래 SQL 조각과 순수 함수(`planQuantities`·`sumPlanQty`)를 함께 고친다 — 응답 칸·목록 필터·자동 계획 판정·초과 검사가
 * 전부 이 두 벌을 쓴다. 갈리면 화면의 잔량과 서버가 막는 수량이 달라진다.
 */
export const PLAN_STATUSES = ['UNPLANNED', 'PARTIAL', 'PLANNED'] as const;
/** UNPLANNED 미계획(확정+작성 0) · PARTIAL 부분계획(잔량 남음) · PLANNED 계획완료(잔량 0 이하 — 작성중만으로 채워도 포함). */
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export interface PlanQtyFact {
  confirmed: boolean;
  /** 확정 계획의 W/O 가 모두 취소됐는가 — `isPlanCancelled`. 작성중 계획은 W/O 가 없어 늘 false. */
  cancelled: boolean;
  plannedQty: Prisma.Decimal;
  /** 이월 잔량 — `readCarriedOver`. */
  carriedOverQty: Prisma.Decimal;
  /** 초과 생산 — `readCarriedOver`. */
  overProducedQty: Prisma.Decimal;
}

export interface PlanQuantities {
  confirmedQty: Prisma.Decimal;
  draftQty: Prisma.Decimal;
  remainingQty: Prisma.Decimal;
  status: PlanStatus;
}

export function isPlanCancelled(workOrderStatuses: readonly string[]): boolean {
  return workOrderStatuses.length > 0 && workOrderStatuses.every((status) => status === 'CANCELLED');
}

export function sumPlanQty(plans: readonly PlanQtyFact[]): Pick<PlanQuantities, 'confirmedQty' | 'draftQty'> {
  const zero = new Prisma.Decimal(0);
  const total = (selected: readonly PlanQtyFact[], key: 'plannedQty' | 'carriedOverQty' | 'overProducedQty'): Prisma.Decimal =>
    selected.reduce((sum, plan) => sum.plus(plan[key]), zero);
  const live = plans.filter((plan) => plan.confirmed && !plan.cancelled);
  const carried = total(live, 'carriedOverQty');
  return {
    confirmedQty: total(live, 'plannedQty').minus(carried).plus(Prisma.Decimal.min(carried, total(live, 'overProducedQty'))),
    draftQty: total(plans.filter((plan) => !plan.confirmed), 'plannedQty'),
  };
}

export function planQuantities(orderQty: Prisma.Decimal, confirmedQty: Prisma.Decimal, draftQty: Prisma.Decimal): PlanQuantities {
  const planned = confirmedQty.plus(draftQty);
  const remainingQty = orderQty.minus(planned);
  const status: PlanStatus = planned.lte(0) ? 'UNPLANNED' : remainingQty.lte(0) ? 'PLANNED' : 'PARTIAL';
  return { confirmedQty, draftQty, remainingQty, status };
}

/** 계획 별칭 `p`. */
export const PLAN_CANCELLED_SQL = Prisma.sql`(EXISTS (SELECT 1 FROM production.work_order w WHERE w.production_plan_id = p.production_plan_id)
  AND NOT EXISTS (SELECT 1 FROM production.work_order w WHERE w.production_plan_id = p.production_plan_id AND w.status_code <> 'CANCELLED'))`;

/**
 * `PLAN_CANCELLED_SQL` 을 W/O 를 계획별로 모은 자리에서 — 별칭 `w`, `GROUP BY w.production_plan_id`. W/O 가 없는 계획은 묶음에 행이
 * 없으니 붙이는 쪽에서 false 로 읽는다.
 */
export const PLAN_CANCELLED_AGG_SQL = Prisma.sql`bool_and(w.status_code = 'CANCELLED')`;

/** 재작업이 아닌 마지막 공정 W/O 인가 — 별칭 `w`. */
const FINAL_OPERATION_SQL = Prisma.sql`(w.work_order_type_code <> 'REWORK'
    AND EXISTS (SELECT 1 FROM planning.routing_operation op WHERE op.routing_operation_id = w.routing_operation_id
      AND op.operation_seq = (SELECT max(last.operation_seq) FROM planning.routing_operation last WHERE last.routing_id = op.routing_id AND last.mes_managed)))`;

/** W/O 의 양품 합 — 별칭 `w`. 정정된 실적은 정정본만 센다. */
const GOOD_QTY_SQL = Prisma.sql`(SELECT COALESCE(sum(r.good_qty), 0) FROM production.production_result r WHERE r.work_order_id = w.work_order_id
      AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id))`;

/** W/O 하나의 이월 잔량 — 별칭 `w`. 이월로 마감한 마지막 공정 W/O 가 아니면 NULL 이다. */
export const CARRIED_OVER_WORK_ORDER_SQL = Prisma.sql`CASE WHEN w.status_code = 'CLOSED' AND w.close_disposition_code = 'CARRY_OVER' AND ${FINAL_OPERATION_SQL}
  THEN GREATEST(w.order_qty - ${GOOD_QTY_SQL}, 0) END`;

/** W/O 하나의 초과 생산 — 별칭 `w`. 초과로 마감한 마지막 공정 W/O 가 아니면 NULL 이다. 초과 마감에는 잔량 처분이 없어 이월과 겹치지 않는다. */
export const OVER_PRODUCED_WORK_ORDER_SQL = Prisma.sql`CASE WHEN w.status_code = 'CLOSED' AND w.close_judgment_code = 'OVER' AND ${FINAL_OPERATION_SQL}
  THEN GREATEST(${GOOD_QTY_SQL} - w.order_qty, 0) END`;

/** 계획 별칭 `p` 의 이월 잔량. */
const CARRIED_OVER_PLAN_SQL = Prisma.sql`LEAST(COALESCE((SELECT sum(${CARRIED_OVER_WORK_ORDER_SQL}) FROM production.work_order w
    WHERE w.production_plan_id = p.production_plan_id), 0), p.planned_qty)`;

/** 계획 별칭 `p` 의 초과 생산. */
const OVER_PRODUCED_PLAN_SQL = Prisma.sql`COALESCE((SELECT sum(${OVER_PRODUCED_WORK_ORDER_SQL}) FROM production.work_order w
    WHERE w.production_plan_id = p.production_plan_id), 0)`;

export type CarryQty = Pick<PlanQtyFact, 'carriedOverQty' | 'overProducedQty'>;
export const NO_CARRY: CarryQty = { carriedOverQty: new Prisma.Decimal(0), overProducedQty: new Prisma.Decimal(0) };

/** 계획마다 이월 잔량과 초과 생산 — 둘 중 하나라도 있는 계획만 담는다(없으면 `NO_CARRY`). */
export async function readCarriedOver(client: Pick<Prisma.TransactionClient, '$queryRaw'>, planIds: readonly bigint[]): Promise<Map<bigint, CarryQty>> {
  if (planIds.length === 0) return new Map();
  const rows = await client.$queryRaw<{ production_plan_id: bigint; carried: Prisma.Decimal; over: Prisma.Decimal }[]>`
    SELECT * FROM (SELECT p.production_plan_id, ${CARRIED_OVER_PLAN_SQL} AS carried, ${OVER_PRODUCED_PLAN_SQL} AS over FROM planning.production_plan p
                    WHERE p.production_plan_id = ANY(${[...planIds]}::bigint[])) qty WHERE carried > 0 OR over > 0`;
  return new Map(rows.map((row) => [row.production_plan_id, { carriedOverQty: new Prisma.Decimal(row.carried), overProducedQty: new Prisma.Decimal(row.over) }]));
}

/** 오더 별칭 `o`. */
export const CONFIRMED_PLAN_QTY_SQL = Prisma.sql`COALESCE((SELECT sum(p.planned_qty - ${CARRIED_OVER_PLAN_SQL}) + LEAST(sum(${CARRIED_OVER_PLAN_SQL}), sum(${OVER_PRODUCED_PLAN_SQL})) FROM planning.production_plan p
   WHERE p.production_order_id = o.production_order_id AND p.status_code = 'CONFIRMED' AND NOT ${PLAN_CANCELLED_SQL}), 0)`;

export const DRAFT_PLAN_QTY_SQL = Prisma.sql`COALESCE((SELECT sum(p.planned_qty) FROM planning.production_plan p
   WHERE p.production_order_id = o.production_order_id AND p.status_code <> 'CONFIRMED'), 0)`;

/** 오더 별칭 `o` — `planQuantities().status` 와 같은 식. 두 수량은 이 파일의 정의로 센 값을 받는다. */
export function planStatusSql(confirmedQty: Prisma.Sql, draftQty: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE
  WHEN (${confirmedQty}) + (${draftQty}) <= 0 THEN 'UNPLANNED'
  WHEN o.order_qty - (${confirmedQty}) - (${draftQty}) <= 0 THEN 'PLANNED'
  ELSE 'PARTIAL'
END`;
}

/**
 * 「확정 계획량 + 작성 수량 + 이번 변경분 ≤ 오더량」을 보장한다. ERP W/O 행을 먼저 잠가 같은 오더의 동시 등록·수정·확정이 줄을 선다 —
 * 합계를 읽는 문장은 잠금을 얻은 «뒤»의 별개 문장이라야 앞선 쪽이 커밋한 계획이 보인다.
 * `delta` 는 이번 쓰기가 합계에 더하는 수량이다: 등록은 수량, 수정은 수량을 늘릴 때의 증가분(줄이는 수정은 검사하지 않는다), 확정은 0(작성 → 확정은 합계를 바꾸지 않는다).
 * `fieldName` 이 없으면 화면 오류다(본문 칸이 없는 확정).
 */
export async function assertWithinOrder(
  tx: Prisma.TransactionClient,
  productionOrderId: bigint,
  delta: Prisma.Decimal,
  fieldName?: string,
): Promise<void> {
  await checkWithinOrder(tx, productionOrderId, delta, fieldName, true);
}

/**
 * 잠그지 않고 같은 검사를 미리 한다 — 채번 «전»에 불러 넘칠 것이 뻔한 요청이 번호를 쓰지 않게. 통과해도 트랜잭션 안의 `assertWithinOrder` 가
 * 다시 본다(그 사이 다른 계획이 들어올 수 있다).
 */
export async function precheckWithinOrder(
  client: Prisma.TransactionClient,
  productionOrderId: bigint,
  delta: Prisma.Decimal,
  fieldName?: string,
  reportAfterDelta = false,
): Promise<void> {
  await checkWithinOrder(client, productionOrderId, delta, fieldName, false, reportAfterDelta);
}

async function checkWithinOrder(
  client: Prisma.TransactionClient,
  productionOrderId: bigint,
  delta: Prisma.Decimal,
  fieldName: string | undefined,
  lock: boolean,
  reportAfterDelta = false,
): Promise<void> {
  const locked = await client.$queryRaw<{ order_qty: Prisma.Decimal; linked_internal_order_id?: bigint | null }[]>(Prisma.sql`
    SELECT order_qty, linked_internal_order_id FROM planning.production_order WHERE production_order_id = ${productionOrderId} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
  if (locked.length === 0) return;
  if (locked[0].linked_internal_order_id != null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.INVALID, message: '이미 생산 오더에 연결된 ERP W/O입니다.' }]);
  }
  const sums = await client.$queryRaw<{ confirmed: Prisma.Decimal; draft: Prisma.Decimal }[]>(Prisma.sql`
    SELECT ${CONFIRMED_PLAN_QTY_SQL} AS confirmed, ${DRAFT_PLAN_QTY_SQL} AS draft
      FROM planning.production_order o WHERE o.production_order_id = ${productionOrderId}`);
  const orderQty = new Prisma.Decimal(locked[0].order_qty);
  const { confirmedQty, draftQty, remainingQty } = planQuantities(orderQty, new Prisma.Decimal(sums[0].confirmed), new Prisma.Decimal(sums[0].draft));
  if (remainingQty.minus(delta).gte(0)) return;

  // `reportAfterDelta` — 본문이 작성중 계획 수량을 고쳐 보낸 경우(계획 제안 확정) 저장값이 아니라 반영 뒤 값을 보인다.
  const draftShown = reportAfterDelta ? draftQty.plus(delta) : draftQty;
  const remainingShown = reportAfterDelta ? remainingQty.minus(delta) : remainingQty;
  const message =
    `ERP W/O 수량을 넘는 계획입니다 — ERP W/O ${orderQty.toString()} · 확정 계획 ${confirmedQty.toString()} · 작성 ${draftShown.toString()}` +
    ` · 잔량 ${remainingShown.toString()}. 계획 수량을 줄이세요.`;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    fieldName === undefined
      ? { scope: 'screen', code: ERROR_CODE.PLAN_QTY_EXCEEDS_ORDER, message }
      : { scope: 'field', field: fieldName, code: ERROR_CODE.PLAN_QTY_EXCEEDS_ORDER, message },
  ]);
}
