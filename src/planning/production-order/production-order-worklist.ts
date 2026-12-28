import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { staysInProcessSql } from '../../core/erp-warehouse/semi-in-process';
import { closeTolerancePctSql } from '../../production/work-order/close-tolerance';
import {
  LIVE_TARGET_WORK_ORDER_SQL,
  OPEN_TARGET_WORK_ORDER_SQL,
  OPEN_WORK_ORDER_SQL,
  PLAN_CANCELLED_AGG_SQL,
  PRODUCED_WORK_ORDER_SQL,
  WORK_ORDER_TARGET_LATERAL_SQL,
  WRITTEN_OFF_WORK_ORDER_SQL,
  countedWriteOffSql,
  planOpenSql,
} from '../production-plan/plan-quantity';

/**
 * 「작업지시 목록」(W-02-01) 칩의 판정 — 조회 때 «저장된» 계획·W/O 로 계산한다. 자동 계획 시도 기록은 보지 않는다.
 * BEFORE_PLAN 계획 전(저장된 계획 0건) · ACTION_REQUIRED 조치 필요 · RELEASE_PENDING 배포 대기 · RELEASED 배포 완료 · CANCELLED 취소(`AUTO_CANCELLED` 포함).
 * ⛔ 두 벌이다 — 응답 칸은 순수 함수 `worklistStateOf`(센 값에서), 목록 필터는 SQL `worklistStateSql`. 같은 식으로 고친다 —
 * 갈리면 칩 건수와 행 표시가 다르다.
 */
export const WORKLIST_STATES = ['BEFORE_PLAN', 'ACTION_REQUIRED', 'RELEASE_PENDING', 'RELEASED', 'CANCELLED'] as const;
export type WorklistState = (typeof WORKLIST_STATES)[number];

const LIVE = Prisma.sql`w.status_code <> 'CANCELLED'`;

/** 배포 전 W/O — 아직 배포되지 않았고(W/O 목록 `released=false`) 배포 전이가 받는 상태(PLANNED·CONFIRMED)인 것. 취소는 빠진다. */
const PENDING = Prisma.sql`w.released_at IS NULL AND w.status_code IN ('PLANNED', 'CONFIRMED')`;

/**
 * 배포 전제 검사(`release-plan.ts` 의 기본 위치 검사·`lineErrors`)가 막는 것 — 셋 중 하나라도 걸린 배포 전 W/O 가 있으면 배포 대기가
 * 아니라 조치 필요다(배포가 400 이 난다). ⛔ 배포 전제 검사를 바꾸면 이 셋도 함께 고친다 — 갈리면 「배포 대기」를 눌러도 배포가 막힌다.
 * 별칭은 `worklistFactsJoin` 의 W/O 묶음 — `w` W/O · `pp` 그 계획 · `po` 그 오더 · `l` 오더와 같은 공장의 라인(없으면 NULL).
 * 라인이 비어도 오더 품목에 기본 라인(`item-default-line.ts`)이 있으면 배포가 채우므로 막히지 않는다.
 */
const ITEM_DEFAULT_LINE = Prisma.sql`EXISTS (
  SELECT 1 FROM mdm.item_production_line ipl
    JOIN mdm.production_line dl ON dl.production_line_id = ipl.production_line_id AND dl.is_active
   WHERE ipl.plant_id = po.plant_id AND ipl.item_id = po.item_id AND ipl.is_default AND ipl.is_active)`;
const LINE_MISSING = Prisma.sql`(w.production_line_id IS NULL AND NOT pp.created_automatically AND NOT ${ITEM_DEFAULT_LINE})`;
const LOCATION_MISSING = Prisma.sql`(w.default_fg_location_id IS NULL AND NOT ${staysInProcessSql({
  itemId: Prisma.sql`w.item_id`, plantId: Prisma.sql`po.plant_id`, createdAutomatically: Prisma.sql`pp.created_automatically`,
})})`;
const LINE_PLANT_MISMATCH = Prisma.sql`(w.production_line_id IS NOT NULL AND l.production_line_id IS NULL)`;
const BLOCKED = Prisma.sql`(${LINE_MISSING} OR ${LOCATION_MISSING} OR ${LINE_PLANT_MISMATCH})`;

/**
 * 오더마다 계획·W/O 를 센 값 — 별칭 `f`, 오더 별칭 `o` 에 붙인다. 계획이 없는 오더는 `f` 가 NULL 이다. 칩 판정·까닭·자동 계획 상태·계획 상태가
 * 모두 이 값을 읽는다. 오더마다 상관 하위질의를 돌리면 오더가 쌓일수록 느려져(성능 #1395) 한 번에 모아 센다.
 * W/O 는 계획을 거쳐 닿는 것만 센다. `ids` 를 주면 묶음 «안»에서 거른다 — 바깥 `IN` 은 GROUP BY 하위질의로 내려가지 않는다.
 * 확정 계획량(만든 수량 + 만들 예정 + 소멸)·작성 수량의 정의는 `plan-quantity.ts` 와 같다(취소된 계획 = W/O 가 하나 이상이고 전부 취소).
 */
export function worklistFactsJoin(ids?: bigint[]): Prisma.Sql {
  const only = (column: Prisma.Sql) => (ids === undefined ? Prisma.empty : Prisma.sql`WHERE ${column} IN (${Prisma.join(ids)})`);
  return Prisma.sql`LEFT JOIN (
    SELECT p.production_order_id,
           bool_or(p.status_code <> 'CONFIRMED') AS has_draft,
           bool_and(p.created_automatically AND COALESCE(pw.cancelled, false)) AS auto_cancelled,
           COALESCE(sum(COALESCE(pw.produced, 0)) FILTER (WHERE ${COUNTED}), 0) AS produced_qty,
           COALESCE(sum(${PLAN_OPEN}) FILTER (WHERE ${COUNTED}), 0) AS open_qty,
           COALESCE(sum(COALESCE(pw.written_off, 0)) FILTER (WHERE ${COUNTED}), 0) AS written_off_qty,
           COALESCE(sum(CASE WHEN COALESCE(pw.live_targets, 0) > 0 THEN pw.target_order_qty ELSE p.planned_qty END) FILTER (WHERE ${COUNTED}), 0) AS ordered_qty,
           COALESCE(sum(pw.open_targets) FILTER (WHERE ${COUNTED}), 0)::int AS open_targets,
           COALESCE(sum(p.planned_qty) FILTER (WHERE p.status_code <> 'CONFIRMED'), 0) AS draft_qty,
           COALESCE(sum(pw.live), 0)::int AS live,
           COALESCE(sum(pw.pending), 0)::int AS pending,
           COALESCE(sum(pw.line_missing), 0)::int AS line_missing,
           COALESCE(sum(pw.location_missing), 0)::int AS location_missing,
           COALESCE(sum(pw.plant_mismatch), 0)::int AS plant_mismatch,
           COALESCE(sum(pw.blocked), 0)::int AS blocked
      FROM planning.production_plan p
      LEFT JOIN (
        SELECT w.production_plan_id, ${PLAN_CANCELLED_AGG_SQL} AS cancelled,
               sum(${PRODUCED_WORK_ORDER_SQL}) AS produced,
               sum(${OPEN_WORK_ORDER_SQL}) AS to_make,
               sum(${WRITTEN_OFF_WORK_ORDER_SQL}) AS written_off,
               count(*) FILTER (WHERE ${LIVE_TARGET_WORK_ORDER_SQL}) AS live_targets,
               sum(w.order_qty) FILTER (WHERE ${LIVE_TARGET_WORK_ORDER_SQL}) AS target_order_qty,
               count(*) FILTER (WHERE ${OPEN_TARGET_WORK_ORDER_SQL}) AS open_targets,
               count(*) FILTER (WHERE ${LIVE}) AS live,
               count(*) FILTER (WHERE ${PENDING}) AS pending,
               count(*) FILTER (WHERE ${PENDING} AND ${LINE_MISSING}) AS line_missing,
               count(*) FILTER (WHERE ${PENDING} AND ${LOCATION_MISSING}) AS location_missing,
               count(*) FILTER (WHERE ${PENDING} AND ${LINE_PLANT_MISMATCH}) AS plant_mismatch,
               count(*) FILTER (WHERE ${PENDING} AND ${BLOCKED}) AS blocked
          FROM production.work_order w ${WORK_ORDER_TARGET_LATERAL_SQL}
          JOIN planning.production_plan pp ON pp.production_plan_id = w.production_plan_id
          JOIN planning.production_order po ON po.production_order_id = pp.production_order_id
          LEFT JOIN mdm.production_line l ON l.production_line_id = w.production_line_id AND l.plant_id = po.plant_id
          ${only(Prisma.sql`pp.production_order_id`)}
         GROUP BY w.production_plan_id) pw ON pw.production_plan_id = p.production_plan_id
     ${only(Prisma.sql`p.production_order_id`)}
     GROUP BY p.production_order_id) f ON f.production_order_id = o.production_order_id`;
}

/** 수량에 드는 계획 `p` — 확정이고 W/O 가 모두 취소되지 않았다. `worklistFactsJoin` 안. */
const COUNTED = Prisma.sql`p.status_code = 'CONFIRMED' AND NOT COALESCE(pw.cancelled, false)`;

/** 계획 `p` 의 만들 예정 — `worklistFactsJoin` 안. */
const PLAN_OPEN = planOpenSql(Prisma.sql`pw.live_targets`, Prisma.sql`pw.to_make`, Prisma.sql`pw.produced`, Prisma.sql`p.planned_qty`);

const HAS_PLAN = Prisma.sql`(f.production_order_id IS NOT NULL)`;

/**
 * 추적 시스템 연동이 세운 계획뿐이고 그 W/O 가 모두 취소됐다 — 실행기가 다시 만들지 않아 할 일이 없으므로 ERP W/O 가 살아 있어도 취소로 본다
 * (사용자 결정 2026-12-23). 사람이 세운 계획이 하나라도 있으면 다시 편성할 수 있어 조치 필요 그대로다.
 */
const AUTO_CANCELLED = Prisma.sql`COALESCE(f.auto_cancelled, false)`;

/** 만든 수량·만들 예정·소멸·확정 계획량(셋의 합)·작성 수량(`worklistFactsJoin`) — 계획이 없으면 0. */
export const PRODUCED_QTY_SQL = Prisma.sql`COALESCE(f.produced_qty, 0)`;
export const OPEN_QTY_SQL = Prisma.sql`COALESCE(f.open_qty, 0)`;
export const WRITTEN_OFF_QTY_SQL = countedWriteOffSql(Prisma.sql`COALESCE(f.written_off_qty, 0)`, PRODUCED_QTY_SQL, OPEN_QTY_SQL, Prisma.sql`o.order_qty`);
export const CONFIRMED_QTY_SQL = Prisma.sql`(${PRODUCED_QTY_SQL} + ${OPEN_QTY_SQL} + ${WRITTEN_OFF_QTY_SQL})`;
export const DRAFT_QTY_SQL = Prisma.sql`COALESCE(f.draft_qty, 0)`;

/** 확정 계획량이 오더 수량 이상. `worklistFactsJoin` 을 붙인 자리에서 쓴다. */
export const AUTO_PLAN_DONE_SQL = Prisma.sql`${CONFIRMED_QTY_SQL} >= o.order_qty`;

/** 모자란 양 — 주문 − 확정 계획량. */
const SHORTFALL = Prisma.sql`(o.order_qty - ${CONFIRMED_QTY_SQL})`;

/** 품목 LOT 크기 — 오더 별칭 `o`. 없거나 0 이하면 NULL 이다. */
const LOT_SIZE = Prisma.sql`(SELECT NULLIF(GREATEST(i.default_production_lot_size, 0), 0) FROM mdm.item i WHERE i.item_id = o.item_id)`;

/**
 * 수량 때문에 사람이 다시 편성해야 하는가(사용자 결정 2026-12-24) — 모자란 양이 있고, ⓐ 지시수량 합(대상 W/O 의 지시수량, 없으면 계획 수량)이
 * 주문에 못 미치거나 ⓑ 안 끝난 대상 W/O 가 없고 모자란 양이 주문의 마감 허용 범위 %(공장 정책 · 없으면 0)를 넘거나 ⓒ 안 끝난 대상 W/O 가 있고 모자란 양이
 * 품목 LOT 하나 이상이다. 주문만큼 지시했고 아직 만드는 중이면 LOT 하나보다 적게 모자란 동안은 알리지 않는다 — LOT 통째로만 만드는 현장은 W/O 마다 자투리가
 * 모자라고, 그때마다 조치 필요가 되면 목록이 계속 바뀐다. 다 끝난 뒤에는 LOT 이 아니라 허용 % 로 가른다 — 정상으로 마감한 W/O 가 남긴 양을 다시 알리지 않는다.
 * LOT 크기가 없는 품목은 ⓒ 가 없다. 판정 SQL 과 응답 칸이 이 조각 하나를 쓴다.
 */
export const QTY_SHORT_SQL = Prisma.sql`(${SHORTFALL} > 0 AND (COALESCE(f.ordered_qty, 0) < o.order_qty
    OR CASE WHEN COALESCE(f.open_targets, 0) = 0 THEN ${SHORTFALL} * 100 > o.order_qty * ${closeTolerancePctSql(Prisma.sql`o.plant_id`)}
            ELSE COALESCE(${SHORTFALL} >= ${LOT_SIZE}, false) END))`;

/** 자동 계획 상태가 없는(`autoPlan` null) 미완료 오더 — 시도도 계획도 없다. `autoPlanStatus` 필터만 쓴다(대체 예정). */
export const AUTO_PLAN_UNTOUCHED_SQL = Prisma.sql`(o.auto_plan_attempted_at IS NULL AND NOT ${HAS_PLAN})`;

/** 오더 별칭 `o` 의 판정 식 — 목록 필터(`WHERE … = 값`)가 쓴다. `worklistFactsJoin` 을 붙인다. `worklistStateOf` 와 같은 순서다. */
export function worklistStateSql(): Prisma.Sql {
  return Prisma.sql`CASE
    WHEN o.status_code = 'CANCELLED' OR ${AUTO_CANCELLED} THEN 'CANCELLED'
    WHEN NOT ${HAS_PLAN} THEN 'BEFORE_PLAN'
    WHEN f.has_draft THEN 'ACTION_REQUIRED'
    WHEN ${QTY_SHORT_SQL} THEN 'ACTION_REQUIRED'
    WHEN f.live = 0 THEN 'ACTION_REQUIRED'
    WHEN f.blocked > 0 THEN 'ACTION_REQUIRED'
    WHEN f.pending > 0 THEN 'RELEASE_PENDING'
    ELSE 'RELEASED'
  END`;
}

/** 계약 enum 밖 값은 400 — 질의는 계약 검증이 enum 을 보지만, 계약 사본을 당기기 전에도 같은 그물을 둔다. */
export function assertWorklistState(value: string | undefined): WorklistState | undefined {
  if (value === undefined) return undefined;
  if ((WORKLIST_STATES as readonly string[]).includes(value)) return value as WorklistState;
  throw new ContractException(HttpStatus.BAD_REQUEST, [{
    scope: 'field', field: 'worklistState', code: ERROR_CODE.INVALID,
    message: `작업지시 목록 칩 값이 아닙니다(${value}) — ${WORKLIST_STATES.join('·')} 중 하나로 다시 조회하세요.`,
  }]);
}

/** 조치 필요의 까닭 — 응답은 이 순서로 낸다. */
export const WORKLIST_REASON_CODES = [
  'DRAFT_PLAN_PENDING',
  'PLAN_QTY_REMAINING',
  'NO_LIVE_WORK_ORDER',
  'WORK_ORDER_LINE_MISSING',
  'WORK_ORDER_LOCATION_MISSING',
  'LINE_PLANT_MISMATCH',
] as const;
export type WorklistReasonCode = (typeof WORKLIST_REASON_CODES)[number];
export interface WorklistReason { code: WorklistReasonCode; workOrderCount: number }

/** 판정(`worklistStateSql`)과 같은 묶음(`worklistFactsJoin`)에서 읽는다 — 칩·까닭·W/O 수가 갈리지 않는다. */
export function worklistReasonCountsSql(): Prisma.Sql {
  return Prisma.sql`(o.status_code = 'CANCELLED' OR ${AUTO_CANCELLED}) AS cancelled,
    ${HAS_PLAN} AS has_plan,
    COALESCE(f.has_draft, false) AS has_draft,
    ${QTY_SHORT_SQL} AS qty_short,
    (${CONFIRMED_QTY_SQL} + ${DRAFT_QTY_SQL} < o.order_qty) AS has_unplanned,
    COALESCE(f.live, 0) AS live,
    COALESCE(f.pending, 0) AS pending,
    COALESCE(f.line_missing, 0) AS line_missing,
    COALESCE(f.location_missing, 0) AS location_missing,
    COALESCE(f.plant_mismatch, 0) AS plant_mismatch,
    COALESCE(f.blocked, 0) AS blocked`;
}

export interface WorklistReasonCounts {
  /** ERP W/O 가 취소됐거나 연동이 세운 계획의 W/O 가 모두 취소됐다(`AUTO_CANCELLED`). */
  cancelled: boolean;
  has_plan: boolean;
  has_draft: boolean;
  /** 수량 때문에 다시 편성해야 한다 — `QTY_SHORT_SQL`. */
  qty_short: boolean;
  has_unplanned: boolean;
  live: number;
  pending: number;
  line_missing: number;
  location_missing: number;
  plant_mismatch: number;
  /** 셋 중 하나라도 걸린 배포 전 W/O 수 — 한 W/O 가 여러 까닭에 세일 수 있어 셋의 합이 아니다. */
  blocked: number;
}

/** `worklistStateSql` 과 같은 식을 센 값으로 — 응답 칸이 쓴다. */
export function worklistStateOf(counts: WorklistReasonCounts): WorklistState {
  if (counts.cancelled) return 'CANCELLED';
  if (!counts.has_plan) return 'BEFORE_PLAN';
  if (counts.has_draft || counts.qty_short || counts.live === 0 || counts.blocked > 0) return 'ACTION_REQUIRED';
  return counts.pending > 0 ? 'RELEASE_PENDING' : 'RELEASED';
}

/** 조치 필요일 때만 낸다. W/O 하나가 여러 까닭에 함께 세일 수 있다. 살아 있는 W/O 가 없다는 까닭은 수량이 모자라지 않을 때만 — 모자라면 잔량이 먼저다. */
export function worklistReasonsOf(state: WorklistState, counts: WorklistReasonCounts): WorklistReason[] | undefined {
  if (state !== 'ACTION_REQUIRED') return undefined;
  const reasons: WorklistReason[] = [];
  if (counts.has_draft) reasons.push({ code: 'DRAFT_PLAN_PENDING', workOrderCount: 0 });
  if (counts.qty_short && counts.has_unplanned) reasons.push({ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 });
  if (!counts.qty_short && counts.live === 0) reasons.push({ code: 'NO_LIVE_WORK_ORDER', workOrderCount: 0 });
  if (counts.line_missing > 0) reasons.push({ code: 'WORK_ORDER_LINE_MISSING', workOrderCount: counts.line_missing });
  if (counts.location_missing > 0) reasons.push({ code: 'WORK_ORDER_LOCATION_MISSING', workOrderCount: counts.location_missing });
  if (counts.plant_mismatch > 0) reasons.push({ code: 'LINE_PLANT_MISMATCH', workOrderCount: counts.plant_mismatch });
  return reasons;
}
