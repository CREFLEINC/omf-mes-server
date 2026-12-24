import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

/**
 * ERP W/O 의 계획 수량 정의 — 이 파일이 한 곳이다. 실제 만든 양으로 센다(사용자 결정 2026-12-24).
 *  - 대상 W/O: 확정 계획의 마지막 MES 관리 공정 W/O, 재작업 제외. 재작업 W/O 의 양품은 세지 않는다 — ERP 생산입고
 *    (`production-receipt.send.ts`)와 같은 기준이다.
 *  - 만든 수량: 대상 W/O 의 양품 합. 진행 중 W/O 도 센다.
 *  - 만들 예정: 마감·취소가 아닌 대상 W/O 의 max(지시수량 − 양품, 0) 합. 살아 있는 대상 W/O 가 없는 계획은 계획 수량에서 만든 수량을 뺀 값이다.
 *  - 소멸: 소멸(WRITE_OFF)로 마감한 대상 W/O 의 지시수량 − 양품 합. 다시 편성하지 않기로 한 수량이다. 오더에는 「오더량 − 만든 수량 − 만들 예정」
 *    까지만 센다(0 아래로는 안 내려간다) — 다른 W/O 가 더 만들어 이미 채운 만큼은 소멸이 아니다. 다 세면 초과가 실제보다 크게 나온다.
 *  - 확정 계획량: 확정 계획 가운데 W/O 가 모두 취소되지 않은 것의 만든 수량 + 만들 예정 + 소멸. 취소는 그 계획에서 전개한 W/O 가 하나 이상이고
 *    전부 CANCELLED 인 경우다(W/O 가 하나도 없으면 취소가 아니다). 이월·정상·초과 마감을 가리지 않는다 — 덜 만들면 잔량이 늘고 더 만들면 준다.
 *  - 작성 수량: 작성중 계획 수량 합.
 *  - 잔량: 오더량 − 확정 계획량 − 작성 수량. 넘게 만들었거나 넘게 계획했으면 음수다.
 * ⛔ 정의를 바꾸면 아래 SQL 조각과 순수 함수(`planQuantities`·`sumPlanQty`)를 함께 고친다 — 응답 칸·목록 필터·자동 계획 판정·초과 검사가
 * 전부 이 두 벌을 쓴다. 갈리면 화면의 잔량과 서버가 막는 수량이 달라진다.
 */
export const PLAN_STATUSES = ['UNPLANNED', 'PARTIAL', 'PLANNED'] as const;
/** UNPLANNED 미계획(확정+작성 0) · PARTIAL 부분계획(잔량 남음) · PLANNED 계획완료(잔량 0 이하 — 작성중만으로 채워도 포함). */
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** 계획 하나의 만든 수량·만들 예정·소멸 — `readPlanSupply`. */
export interface PlanSupply {
  producedQty: Prisma.Decimal;
  openQty: Prisma.Decimal;
  writtenOffQty: Prisma.Decimal;
}

/** 대상 W/O 가 아직 없는 계획 — 계획 수량이 그대로 만들 예정이다. */
export const plannedSupply = (plannedQty: Prisma.Decimal): PlanSupply => ({ producedQty: new Prisma.Decimal(0), openQty: plannedQty, writtenOffQty: new Prisma.Decimal(0) });

export interface PlanQtyFact extends PlanSupply {
  confirmed: boolean;
  /** 확정 계획의 W/O 가 모두 취소됐는가 — `isPlanCancelled`. 작성중 계획은 W/O 가 없어 늘 false. */
  cancelled: boolean;
  plannedQty: Prisma.Decimal;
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

export function sumPlanQty(plans: readonly PlanQtyFact[], orderQty: Prisma.Decimal): Pick<PlanQuantities, 'confirmedQty' | 'draftQty'> & PlanSupply {
  const zero = new Prisma.Decimal(0);
  const total = (selected: readonly PlanQtyFact[], key: 'plannedQty' | keyof PlanSupply): Prisma.Decimal =>
    selected.reduce((sum, plan) => sum.plus(plan[key]), zero);
  const live = plans.filter((plan) => plan.confirmed && !plan.cancelled);
  const producedQty = total(live, 'producedQty');
  const openQty = total(live, 'openQty');
  const writtenOffQty = Prisma.Decimal.min(total(live, 'writtenOffQty'), Prisma.Decimal.max(orderQty.minus(producedQty).minus(openQty), zero));
  return {
    producedQty, openQty, writtenOffQty,
    confirmedQty: producedQty.plus(openQty).plus(writtenOffQty),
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

/**
 * W/O `w` 마다 한 번만 판정한다 — `wt.target`(대상 W/O 인가) · `wg.good`(대상 W/O 의 양품 합, 아니면 NULL). W/O 를 읽는 FROM 바로 뒤에 붙이고
 * 아래 네 조각을 그 자리에서 쓴다.
 */
export const WORK_ORDER_TARGET_LATERAL_SQL = Prisma.sql`CROSS JOIN LATERAL (SELECT ${FINAL_OPERATION_SQL} AS target) wt
  CROSS JOIN LATERAL (SELECT CASE WHEN wt.target THEN ${GOOD_QTY_SQL} END AS good) wg`;
const SHORT_SQL = Prisma.sql`GREATEST(w.order_qty - wg.good, 0)`;
/** W/O 하나의 만든 수량 · 만들 예정 · 소멸 — 대상 W/O 가 아니면 NULL 이다. 묶어서 `sum` 한다. */
export const PRODUCED_WORK_ORDER_SQL = Prisma.sql`wg.good`;
/** 안 끝난(마감·취소가 아닌) 대상 W/O 인가 — `count(*) FILTER` 로 센다. */
export const OPEN_TARGET_WORK_ORDER_SQL = Prisma.sql`(wt.target AND w.status_code NOT IN ('CLOSED', 'CANCELLED'))`;
export const OPEN_WORK_ORDER_SQL = Prisma.sql`CASE WHEN ${OPEN_TARGET_WORK_ORDER_SQL} THEN ${SHORT_SQL} END`;
export const WRITTEN_OFF_WORK_ORDER_SQL = Prisma.sql`CASE WHEN wt.target AND w.status_code = 'CLOSED' AND w.close_disposition_code = 'WRITE_OFF' THEN ${SHORT_SQL} END`;
/** 살아 있는 대상 W/O 인가 — `count(*) FILTER` 로 센다. */
export const LIVE_TARGET_WORK_ORDER_SQL = Prisma.sql`(wt.target AND w.status_code <> 'CANCELLED')`;

/** 계획의 만들 예정 — 그 계획의 W/O 를 모은 값(살아 있는 대상 W/O 수 · 만들 예정 합 · 만든 수량 합)과 계획 수량에서. */
export function planOpenSql(liveTargets: Prisma.Sql, open: Prisma.Sql, produced: Prisma.Sql, plannedQty: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`CASE WHEN COALESCE(${liveTargets}, 0) > 0 THEN COALESCE(${open}, 0) ELSE GREATEST(${plannedQty} - COALESCE(${produced}, 0), 0) END`;
}

/** 계획 별칭 `p` 의 W/O 를 모은 한 줄 — `s.produced` · `s.to_make` · `s.written_off`. W/O 가 없으면 0 · 계획 수량 · 0 이다. */
const PLAN_SUPPLY_LATERAL_SQL = Prisma.sql`CROSS JOIN LATERAL (
    SELECT COALESCE(sum(${PRODUCED_WORK_ORDER_SQL}), 0) AS produced,
           ${planOpenSql(Prisma.sql`count(*) FILTER (WHERE ${LIVE_TARGET_WORK_ORDER_SQL})`, Prisma.sql`sum(${OPEN_WORK_ORDER_SQL})`, Prisma.sql`sum(${PRODUCED_WORK_ORDER_SQL})`, Prisma.sql`p.planned_qty`)} AS to_make,
           COALESCE(sum(${WRITTEN_OFF_WORK_ORDER_SQL}), 0) AS written_off
      FROM production.work_order w ${WORK_ORDER_TARGET_LATERAL_SQL}
     WHERE w.production_plan_id = p.production_plan_id) s`;

/** 계획마다 만든 수량 · 만들 예정 · 소멸 — 물은 계획을 모두 담는다. */
export async function readPlanSupply(client: Pick<Prisma.TransactionClient, '$queryRaw'>, planIds: readonly bigint[]): Promise<Map<bigint, PlanSupply>> {
  if (planIds.length === 0) return new Map();
  const rows = await client.$queryRaw<{ production_plan_id: bigint; produced: Prisma.Decimal; to_make: Prisma.Decimal; written_off: Prisma.Decimal }[]>`
    SELECT p.production_plan_id, s.produced, s.to_make, s.written_off FROM planning.production_plan p ${PLAN_SUPPLY_LATERAL_SQL}
     WHERE p.production_plan_id = ANY(${[...planIds]}::bigint[])`;
  return new Map(rows.map((row) => [
    row.production_plan_id,
    { producedQty: new Prisma.Decimal(row.produced), openQty: new Prisma.Decimal(row.to_make), writtenOffQty: new Prisma.Decimal(row.written_off) },
  ]));
}

/**
 * 계획의 이월 잔량(`ProductionPlan.carriedOverQty`) — 이월로 마감한 대상 W/O 의 지시수량 − 양품, 계획 수량까지. 있는 계획만 담는다.
 * 수량 정의에는 쓰지 않는다 — 이월한 만큼은 만든 수량이 모자라 이미 잔량에 들어 있다.
 */
export async function readCarriedOver(client: Pick<Prisma.TransactionClient, '$queryRaw'>, planIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  if (planIds.length === 0) return new Map();
  const rows = await client.$queryRaw<{ production_plan_id: bigint; carried: Prisma.Decimal }[]>`
    SELECT * FROM (SELECT p.production_plan_id, LEAST(COALESCE((
                     SELECT sum(CASE WHEN wt.target AND w.status_code = 'CLOSED' AND w.close_disposition_code = 'CARRY_OVER' THEN ${SHORT_SQL} END)
                       FROM production.work_order w ${WORK_ORDER_TARGET_LATERAL_SQL} WHERE w.production_plan_id = p.production_plan_id), 0), p.planned_qty) AS carried
                     FROM planning.production_plan p WHERE p.production_plan_id = ANY(${[...planIds]}::bigint[])) qty WHERE carried > 0`;
  return new Map(rows.map((row) => [row.production_plan_id, new Prisma.Decimal(row.carried)]));
}

/** 오더에 세는 소멸 — 소멸 마감이 남긴 양 합을 「오더량 − 만든 수량 − 만들 예정」까지만. `sumPlanQty` 와 같은 식. */
export function countedWriteOffSql(writtenOff: Prisma.Sql, produced: Prisma.Sql, open: Prisma.Sql, orderQty: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`LEAST(${writtenOff}, GREATEST(${orderQty} - ${produced} - ${open}, 0))`;
}

/** 오더 별칭 `o`. */
export const CONFIRMED_PLAN_QTY_SQL = Prisma.sql`COALESCE((SELECT sum(s.produced + s.to_make)
    + ${countedWriteOffSql(Prisma.sql`sum(s.written_off)`, Prisma.sql`sum(s.produced)`, Prisma.sql`sum(s.to_make)`, Prisma.sql`o.order_qty`)} FROM planning.production_plan p ${PLAN_SUPPLY_LATERAL_SQL}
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
