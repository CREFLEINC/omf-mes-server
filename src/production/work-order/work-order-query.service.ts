import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest } from '../../common/pagination';
import type { TerminalContext } from '../../auth/terminal-context';
import { canReturnMaterial, isFieldReturnListQuery } from '../../auth/terminal-material-return-scope';
import { ReconcileBlocker, WORK_ORDER_LOT_SOURCE, liveAllocatedQty } from '../../core/lot';
import { productionWarehouseChoices, productionWarehousePlants } from '../../core/material-issue/source-warehouse';
import { PrismaService } from '../../prisma/prisma.service';
import { previousMoldOf } from './previous-mold';
import { unsettledCancelled } from './cancelled-settlement';
import { AutoFinalizeSummary, autoFinalizeScope } from './auto-finalize-scope';
import { AutoFinalizeView, autoFinalizeViews } from './auto-finalize-status';
import { FinalCloseFacts, loadFinalCloseFacts } from './final-close-load';
import { mapLimit } from './map-limit';
import { TRACKING_WORK_ORDER } from './tracking-work-order';
import { wipReconcileOf, wipReconcileView } from './wip-reconcile-load';
import { wipSourceOperations } from './wip-source-operation';
import { WORK_ORDER_CLOSE_TOLERANCE_PCT_SQL, closeTolerancePctOf } from './close-tolerance';
import { completionJudgmentSql } from './completion';
import { ValidationSummary, summarize, summaryWithFindings, validateWorkOrders } from './validation';
import { bomChildItemIds } from './work-order-bom-items';
import {
  RELEASABLE_ELIGIBLE_WHERE,
  WORK_HISTORY_ORDER_BY,
  WorkOrderListQuery,
  achievementOrderedIds,
  achievementSortDirection,
  assertJudgmentScope,
  buildOrderBy,
  buildWorkOrderWhere,
  workOrderPlantWhere,
} from './work-order-list-where';
import {
  ACTIVE_RESULT_WHERE,
  PreIssuedLotSummaryView,
  ResultSums,
  WorkOrderProgressView,
  preIssuedLotsOf,
  preIssuedLotsOfMany,
  progressOfMany,
} from './work-order-progress';
import { workOrderProgressOf } from './work-order-progress-load';
import { UNDETERMINABLE_DELAY_WHERE, WorkOrderListSummary, delayedWhere, workOrderListSummaryOf } from './work-order-summary';
import {
  DISPLAY_JOIN,
  WorkOrderResourcePlanView,
  WorkOrderRow,
  WorkOrderView,
  workOrderResourcePlanView,
  workOrderView,
} from './work-order-view';

/** 목록 행 — 상세와 «같은» 매퍼(`workOrderView`)를 쓰고 `validation` 만 `withValidation` 일 때 얹는다. */
export type WorkOrderListItem = Omit<WorkOrderView, 'validation'> & {
  validation?: ValidationSummary;
  /** `workOrderIds` 로 집은 목록에만 — 상세의 같은 칸과 같은 판정이다. */
  productionWarehouseMode?: boolean;
  /** 최종 마감 대기 W/O 가 막힌 까닭 하나(피처 020 FR-018 · 018 FR-005) — 출고 취소 대기 → 자재 불일치 → 투입 확인 안 됨 → 반납 미수령 → 반제품 투입 부족. 막힘이 없으면 키가 없다. */
  consumptionBlockCode?: ConsumptionBlockCode;
  /** 최종 마감 대기 W/O 의 자동 최종 마감 상태와 막힌 이유 전부(사용자 결정 2026-12-22). */
  autoFinalize?: AutoFinalizeView;
};
type ConsumptionBlockCode = ReconcileBlocker['code'];
export type WorkOrderListResponse = PagedResponse<WorkOrderListItem> & { summary?: WorkOrderListSummary; autoFinalizeSummary?: AutoFinalizeSummary };

/** `integration_message.target_type_code` — ⑥ 마감이 아웃박스에 적재할 때 같은 값을 쓴다. */
const WORK_ORDER_TARGET_TYPE = 'WORK_ORDER';

/** 행별 소모 대조를 동시에 돌리는 개수 — 연결 풀은 20개이고 대조(`loadFinalCloseFacts`) 하나가 연결을 최대 7개 쓴다(4개면 실측 최대 10 · p95 6). */
const RECONCILE_CONCURRENCY = 4;

/** 계약 상세 질의 둘뿐 — `withValidation` 은 «없다»(§7-6). 기본값은 가드가 안 채운다. */
export interface WorkOrderDetailQuery {
  withProgress?: boolean;
  withPreIssuedLots?: boolean;
  /** POP 마감 창의 반제품 투입 부족 안내(피처 018 FR-008d) — 최종 마감과 같은 반제품 대조 셈을 `wipReconcileResult` 로 싣는다. */
  withWipReconcile?: boolean;
}

/** 조회 3건 — 상세 GET(①) · 4M 계획 배정 목록(①) · 목록 GET(②, 질의 23). */
@Injectable()
export class WorkOrderQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** where 는 순수 함수가 짓고 `releasable`ⓒ 만 후보를 좁혀 뺀다(N+1 금지 · §7-5). */
  async list(query: WorkOrderListQuery, terminal?: TerminalContext): Promise<WorkOrderListResponse> {
    const page = pageRequest(query);
    const achievementDirection = achievementSortDirection(query);
    assertJudgmentScope(query);
    const orderBy = achievementDirection !== null ? undefined
      : query.workHistory === true ? WORK_HISTORY_ORDER_BY : buildOrderBy(query.sort);
    const scopedWhere = await workOrderListWhere(this.prisma, query, terminal, true);
    const now = new Date();
    const auto = await autoFinalizeScope(this.prisma, await this.mismatchWhere(
      await this.judgmentWhere(await this.releasableWhere(scopedWhere, query.releasable), query.completionJudgmentCode), query.consumptionMismatch,
    ), query, now, RECONCILE_CONCURRENCY);
    const where = auto.where;

    // `withSummary` 는 목록·건수·요약을 «같은 트랜잭션»에서 낸다(계약).
    const { rows, total, summary } = await this.prisma.$transaction(async (tx) => {
      const achievement = achievementDirection === null ? null
        : await this.achievementPage(tx, where, achievementDirection, page.skip, page.take);
      const rows = achievement === null
        ? await tx.work_order.findMany({ where, orderBy, skip: page.skip, take: page.take, include: DISPLAY_JOIN })
        : achievement.rows;
      const total = achievement === null ? await tx.work_order.count({ where }) : achievement.total;
      const summary = query.withSummary === true ? await this.summaryOf(tx, where, total, now) : undefined;
      return { rows, total, summary };
    });
    const ids = rows.map((row) => row.work_order_id);

    const [progress, preIssuedLots, erpQueued, validation, closers, awaiting, sources, warehouseMode] = await Promise.all([
      query.withProgress === false ? undefined : this.progressMany(rows),
      query.withPreIssuedLots === true ? this.preIssuedLotsMany(ids) : undefined,
      this.erpQueuedMany(ids),
      query.withValidation === true ? this.validationMany(ids) : undefined,
      this.closersOf(rows),
      this.awaitingFinalCloseOf(rows, now, auto.facts),
      wipSourceOperations(this.prisma, rows.map((row) => row.routing_operation_id)),
      query.workOrderIds === undefined ? undefined : this.warehouseModeIds(ids),
    ]);

    const items: WorkOrderListItem[] = rows.map((row) => {
      const view = workOrderView(row, {
        progress: progress?.get(row.work_order_id),
        preIssuedLots: query.withPreIssuedLots === true ? (preIssuedLots?.get(row.work_order_id) ?? preIssuedLotsOf([], [])) : undefined,
        erpMessageQueued: erpQueued.has(row.work_order_id),
        closedByUser: closedByUserOf(row, closers),
        wipSourceOperation: sources.get(row.routing_operation_id) ?? null,
      });
      const block = awaiting.blocks.get(row.work_order_id);
      const autoFinalize = awaiting.autoFinalize.get(row.work_order_id);
      const item = {
        ...view, ...(block === undefined ? {} : { consumptionBlockCode: block }), ...(autoFinalize === undefined ? {} : { autoFinalize }),
        ...(warehouseMode === undefined ? {} : { productionWarehouseMode: warehouseMode.has(row.work_order_id) }),
      };
      return query.withValidation === true ? { ...item, validation: validation?.get(row.work_order_id) } : item;
    });
    return { items, page: { page: page.page, size: page.size, total }, summary, ...(auto.summary === undefined ? {} : { autoFinalizeSummary: auto.summary }) };
  }

  private async achievementPage(
    tx: Prisma.TransactionClient,
    where: Prisma.work_orderWhereInput,
    direction: 'asc' | 'desc',
    skip: number,
    take: number,
  ): Promise<{ rows: WorkOrderRow[]; total: number }> {
    // Prisma cannot order by a ratio of an aggregate and a parent column. Filter the complete
    // bounded-period population first, aggregate active result rows once, then slice the order.
    const candidates = await tx.work_order.findMany({
      where, select: { work_order_id: true, order_qty: true },
    });
    if (candidates.length === 0) return { rows: [], total: 0 };
    const groups = await tx.production_result.groupBy({
      by: ['work_order_id'],
      where: { work_order_id: { in: candidates.map((row) => row.work_order_id) }, ...ACTIVE_RESULT_WHERE },
      _sum: { good_qty: true },
    });
    const goodQtyByWorkOrder = new Map(groups.map((row) => [row.work_order_id, row._sum.good_qty]));
    const orderedIds = achievementOrderedIds(candidates, goodQtyByWorkOrder, direction);
    const pageIds = orderedIds.slice(skip, skip + take);
    if (pageIds.length === 0) return { rows: [], total: candidates.length };
    const fetched = await tx.work_order.findMany({
      where: { work_order_id: { in: pageIds } }, include: DISPLAY_JOIN,
    });
    const byId = new Map(fetched.map((row) => [row.work_order_id, row]));
    return { rows: pageIds.map((id) => {
      const row = byId.get(id);
      if (!row) throw new Error('달성률 정렬 중 MES W/O 가 조회되지 않았습니다.');
      return row;
    }), total: candidates.length };
  }

  /** ⓐⓑ+유형으로 좁힌 후보만 점검(③)한다 — 페이지 밖도 봐야 「true 의 여집합」이 맞다. 후보 수와 상관없이 한 번에 읽는다(`validateWorkOrders`). */
  private async releasableWhere(base: Prisma.work_orderWhereInput, releasable?: boolean): Promise<Prisma.work_orderWhereInput> {
    if (releasable === undefined) return base;

    const candidates = await this.prisma.work_order.findMany({
      where: { AND: [base, RELEASABLE_ELIGIBLE_WHERE] },
      select: { work_order_id: true },
    });
    const reports = await validateWorkOrders(this.prisma, candidates.map((row) => row.work_order_id));
    const passingIds = [...reports].filter(([, report]) => summarize(report).blockCount === 0).map(([id]) => id);

    // `releasable=false` 는 그 여집합이다 — 후보 밖(이미 배포됐거나 자원 미배정·긴급)도 포함한다.
    const idFilter = releasable ? { work_order_id: { in: passingIds } } : { work_order_id: { notIn: passingIds } };
    return { AND: [base, idFilter] };
  }

  /**
   * 판정 필터 — 조회의 `progress.completionJudgmentCode` 와 «같은» 식(정정된 원본을 뺀 양품 합 vs 지시수량,
   * 공장 정책의 허용 %)을 SQL 로 옮겨 쪽·총계가 맞게 거른다. 후보는 다른 질의로 먼저 좁힌다.
   */
  private async judgmentWhere(
    base: Prisma.work_orderWhereInput,
    judgment: WorkOrderListQuery['completionJudgmentCode'],
  ): Promise<Prisma.work_orderWhereInput> {
    if (judgment === undefined) return base;
    const candidates = (await this.prisma.work_order.findMany({ where: base, select: { work_order_id: true } }))
      .map((row) => row.work_order_id);
    if (candidates.length === 0) return { AND: [base, { work_order_id: { in: [] } }] };
    const rows = await this.prisma.$queryRaw<{ work_order_id: bigint }[]>`
      SELECT wo.work_order_id
        FROM production.work_order wo
        CROSS JOIN LATERAL (
          SELECT COALESCE(SUM(pr.good_qty), 0) AS good
            FROM production.production_result pr
           WHERE pr.work_order_id = wo.work_order_id
             AND NOT EXISTS (SELECT 1 FROM production.production_result c
                              WHERE c.corrects_production_result_id = pr.production_result_id)
        ) s
       WHERE wo.work_order_id = ANY(${candidates})
         AND ${completionJudgmentSql(Prisma.sql`s.good`, Prisma.sql`wo.order_qty`, WORK_ORDER_CLOSE_TOLERANCE_PCT_SQL)} = ${judgment}`;
    return { AND: [base, { work_order_id: { in: rows.map((row) => row.work_order_id) } }] };
  }

  /**
   * 「최종 마감 대기 · 소모 불일치」(피처 020 FR-018 · R-10) — 후보(마감 또는 자재 정산이 남은 취소 ∧ 최종 마감 안 됨 ∧ 연동 아님)를 SQL 로
   * 좁히고, 최종 마감과 «같은» 대조(`loadFinalCloseFacts`)로 막힘이 있는 W/O 만 남긴다. `false` 는 그 여집합이다.
   */
  private async mismatchWhere(base: Prisma.work_orderWhereInput, mismatch: boolean | undefined): Promise<Prisma.work_orderWhereInput> {
    if (mismatch === undefined) return base;
    const candidates = await this.prisma.work_order.findMany({
      where: { AND: [base, { work_order_final_close: { is: null }, NOT: TRACKING_WORK_ORDER,
        OR: [{ status_code: 'CLOSED' }, { work_order_id: { in: await unsettledCancelled(this.prisma) } }] }] },
      select: { work_order_id: true },
    });
    const checked = await mapLimit(candidates, RECONCILE_CONCURRENCY, async ({ work_order_id: id }) =>
      ({ id, blocked: (await loadFinalCloseFacts(this.prisma, id)).reconcile.blockers.length > 0 }));
    const blocked = checked.filter((row) => row.blocked).map((row) => row.id);
    return { AND: [base, { work_order_id: mismatch ? { in: blocked } : { notIn: blocked } }] };
  }

  /**
   * 이 쪽의 최종 마감 대기(자재 정산이 남은 취소 포함) W/O 마다 막힘 하나와 자동 최종 마감 상태 — 최종 마감과 같은 대조(`loadFinalCloseFacts`)를
   * 한 번 세서 둘 다 낸다. 연동 W/O 는 막힘이 없다.
   */
  private async awaitingFinalCloseOf(rows: readonly WorkOrderRow[], now: Date, counted: ReadonlyMap<bigint, FinalCloseFacts>) {
    const cancelled = new Set(await unsettledCancelled(this.prisma, rows.filter((row) => row.status_code === 'CANCELLED').map((row) => row.work_order_id)));
    const targets = rows.filter((candidate) => (candidate.status_code === 'CLOSED' && candidate.work_order_final_close === null) || cancelled.has(candidate.work_order_id));
    // 자동 최종 마감 거르기·합계가 이미 센 W/O 는 다시 세지 않는다.
    const facts = await mapLimit(targets, RECONCILE_CONCURRENCY, async ({ work_order_id: id }) => counted.get(id) ?? loadFinalCloseFacts(this.prisma, id));
    const blocks = new Map<bigint, ConsumptionBlockCode>();
    for (const fact of facts) if (fact.reconcile.blockers.length > 0) blocks.set(fact.workOrderId, fact.reconcile.blockers[0].code);
    return { blocks, autoFinalize: await autoFinalizeViews(this.prisma, facts, now) };
  }

  private async summaryOf(
    tx: Prisma.TransactionClient,
    where: Prisma.work_orderWhereInput,
    totalCount: number,
    now: Date,
  ): Promise<WorkOrderListSummary> {
    const [statusCounts, orderQtyAgg, resultAgg, delayedCount, undeterminableDelayCount] = await Promise.all([
      tx.work_order.groupBy({ by: ['status_code'], where, _count: { work_order_id: true } }),
      tx.work_order.aggregate({ where, _sum: { order_qty: true } }),
      tx.production_result.aggregate({
        where: { work_order: where, ...ACTIVE_RESULT_WHERE },
        _sum: { good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true },
      }),
      tx.work_order.count({ where: { AND: [where, delayedWhere(now)] } }),
      tx.work_order.count({ where: { AND: [where, UNDETERMINABLE_DELAY_WHERE] } }),
    ]);
    return workOrderListSummaryOf({ totalCount, statusCounts, orderQtySum: orderQtyAgg._sum.order_qty, resultSums: resultAgg._sum, delayedCount, undeterminableDelayCount });
  }

  private async progressMany(rows: WorkOrderRow[]): Promise<Map<bigint, WorkOrderProgressView>> {
    const groups = await this.prisma.production_result.groupBy({
      by: ['work_order_id'],
      where: { work_order_id: { in: rows.map((row) => row.work_order_id) }, ...ACTIVE_RESULT_WHERE },
      _sum: { good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true },
    });
    const sums = new Map<bigint, ResultSums>(groups.map((group) => [group.work_order_id, group._sum]));
    const inputs = rows.map((row) => ({ workOrderId: row.work_order_id, orderQty: row.order_qty, statusCode: row.status_code, plannedEndAt: row.planned_end_at, completedAt: row.completed_at }));
    return progressOfMany(inputs, sums, await closeTolerancePctOf(this.prisma, rows.map((row) => row.work_order_id)), new Date());
  }

  /** ①의 단건 정의(`production_result_lot_allocation` 유무)와 «같은» 집계를 `GROUP BY source_id` 로 낸다. */
  private async preIssuedLotsMany(workOrderIds: bigint[]): Promise<Map<bigint, PreIssuedLotSummaryView>> {
    const slots = await this.prisma.lot.findMany({
      where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: { in: workOrderIds } },
      select: { lot_id: true, source_id: true },
    });
    if (slots.length === 0) return new Map();

    const allocated = await withResultLots(this.prisma, slots.map((slot) => slot.lot_id));
    return preIssuedLotsOfMany(slots.map((slot) => ({ workOrderId: slot.source_id, lotId: slot.lot_id })), allocated);
  }

  private async erpQueuedMany(workOrderIds: bigint[]): Promise<Set<bigint>> {
    const rows = await this.prisma.integration_message.findMany({
      where: { target_type_code: WORK_ORDER_TARGET_TYPE, target_id: { in: workOrderIds } },
      select: { target_id: true },
      distinct: ['target_id'],
    });
    return new Set(rows.map((row) => row.target_id));
  }

  /** 생산 창고 규칙(FR-009a) 공장의 W/O — 상세(`productionWarehouseChoices`)와 같이 계획의 ERP W/O 공장으로 본다. */
  private async warehouseModeIds(workOrderIds: bigint[]): Promise<Set<bigint>> {
    const rows = await this.prisma.work_order.findMany({
      where: { work_order_id: { in: workOrderIds } },
      select: { work_order_id: true, production_plan: { select: { production_order: { select: { plant_id: true } } } } },
    });
    const plantOf = new Map(rows.flatMap((row) => (row.production_plan === null ? [] : [[row.work_order_id, row.production_plan.production_order.plant_id] as const])));
    const plants = await productionWarehousePlants(this.prisma, [...new Set(plantOf.values())]);
    return new Set([...plantOf].filter(([, plantId]) => plants.has(plantId)).map(([id]) => id));
  }

  /** 목록 `withValidation` — 페이지 안 행만 한 번에 점검한다(`releasable` 후보 집합과는 별개). */
  private async validationMany(workOrderIds: bigint[]): Promise<Map<bigint, ValidationSummary>> {
    const reports = await validateWorkOrders(this.prisma, workOrderIds);
    return new Map([...reports].map(([id, report]) => [id, summaryWithFindings(report)]));
  }

  /** 없으면 404 다(계약 선언). */
  async detail(workOrderId: number, query: WorkOrderDetailQuery): Promise<{ view: WorkOrderView & { previousMoldId: number | null }; versionNo: number }> {
    const row = await this.prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, include: DISPLAY_JOIN });
    if (!row) throw new NotFoundException('없는 MES W/O 입니다.');

    const [progress, preIssuedLots, erpMessageQueued, voidedLotCount, closers, warehouses, sources, wipReconcileResult, previousMoldId] = await Promise.all([
      // 마감 사유 추천은 공장 날짜로 가른다 — 단건만 싣는다(사용자 결정 2026-12-21).
      query.withProgress === false ? undefined : this.timezoneOf(row.work_order_id).then((timezone) => workOrderProgressOf(this.prisma, row, { timezone })),
      query.withPreIssuedLots === true ? this.preIssuedLots(row.work_order_id) : undefined,
      this.erpQueued(row.work_order_id),
      row.closed_at === null ? undefined : this.voidedLots(row.work_order_id),
      this.closersOf([row]),
      // W-02-10 출발 창고 칸(피처 003) — 상세에만 싣는다.
      productionWarehouseChoices(this.prisma, row.work_order_id),
      wipSourceOperations(this.prisma, [row.routing_operation_id]),
      // 플래그가 없으면 셈도 칸도 없다 — 목록·다른 화면 비용 0(R-11). 앞 공정이 없으면 null.
      query.withWipReconcile === true ? wipReconcileOf(this.prisma, row.work_order_id).then((facts) => wipReconcileView(this.prisma, facts)) : undefined,
      previousMoldOf(this.prisma, row),
    ]);
    const closedByUser = closedByUserOf(row, closers);
    const wipSourceOperation = sources.get(row.routing_operation_id) ?? null;
    return {
      view: {
        ...workOrderView(row, { progress, preIssuedLots, erpMessageQueued, voidedLotCount, closedByUser, wipSourceOperation }), ...warehouses,
        ...(query.withWipReconcile === true ? { wipReconcileResult } : {}),
        previousMoldId: previousMoldId === null ? null : Number(previousMoldId),
      },
      versionNo: row.version_no,
    };
  }

  /** W/O 의 공장 시간대 — 생산계획의 ERP W/O 공장, 없으면 라인의 공장(점검·일별 실적과 같은 순서). 모르면 null(현장 시간대로 읽는다). */
  private async timezoneOf(workOrderId: bigint): Promise<string | null> {
    const row = await this.prisma.work_order.findUnique({
      where: { work_order_id: workOrderId },
      select: {
        production_plan: { select: { production_order: { select: { plant: { select: { timezone_code: true } } } } } },
        production_line: { select: { plant: { select: { timezone_code: true } } } },
      },
    });
    return row?.production_plan?.production_order.plant.timezone_code ?? row?.production_line?.plant.timezone_code ?? null;
  }

  /** 404 는 계약 미선언이나 낸다 — 없는 W/O 의 빈 배열과 「배정이 없다」를 가른다(§7-3 · 선례). */
  async resourcePlans(workOrderId: number): Promise<WorkOrderResourcePlanView[]> {
    const exists = await this.prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: { work_order_id: true } });
    if (!exists) throw new NotFoundException('없는 MES W/O 입니다.');

    const rows = await this.prisma.work_order_resource_assignment.findMany({
      where: { work_order_id: workOrderId },
      orderBy: { work_order_resource_assignment_id: 'asc' },
    });
    return rows.map(workOrderResourcePlanView);
  }

  /**
   * 관리웹 마감자 — 마감된 W/O 는 `trg_work_order_closed_immutable` 이 UPDATE 를 막아 `updated_by` 가 곧 마감한 계정이다.
   * POP 마감(`closed_worker_id`)은 계정이 없어 읽지 않는다.
   */
  private async closersOf(rows: WorkOrderRow[]): Promise<Map<bigint, string>> {
    const userIds = [...new Set(rows.filter(isWebClosed).map((row) => row.updated_by as bigint))];
    if (userIds.length === 0) return new Map();
    const users = await this.prisma.app_user.findMany({
      where: { app_user_id: { in: userIds } },
      select: { app_user_id: true, user_name: true },
    });
    return new Map(users.map((user) => [user.app_user_id, user.user_name]));
  }

  /** 마감된 W/O 의 폐번 슬롯 — 취소된 W/O 는 마감되지 않으므로 이 수는 마감이 폐번한 것이다. */
  private voidedLots(workOrderId: bigint): Promise<number> {
    return this.prisma.lot.count({
      where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId, lifecycle_status_code: 'VOIDED' },
    });
  }

  private async preIssuedLots(workOrderId: bigint): Promise<PreIssuedLotSummaryView> {
    const where = { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId };
    const slots = await this.prisma.lot.findMany({ where, select: { lot_id: true } });
    const lotIds = slots.map((slot) => slot.lot_id);
    if (lotIds.length === 0) return preIssuedLotsOf([], []);

    return preIssuedLotsOf(lotIds, await withResultLots(this.prisma, lotIds));
  }

  private async erpQueued(workOrderId: bigint): Promise<boolean> {
    const where = { target_type_code: WORK_ORDER_TARGET_TYPE, target_id: workOrderId };
    const queued = await this.prisma.integration_message.findFirst({ where, select: { integration_message_id: true } });
    return queued !== null;
  }
}

function isWebClosed(row: WorkOrderRow): boolean {
  return row.closed_at !== null && row.closed_worker_id === null && row.updated_by !== null;
}

function closedByUserOf(row: WorkOrderRow, closers: Map<bigint, string>): { id: bigint; name?: string } | undefined {
  return isWebClosed(row) ? { id: row.updated_by as bigint, name: closers.get(row.updated_by as bigint) } : undefined;
}

/**
 * W/O 목록의 조건 + 단말 범위 — 단말 작업 수(POP 작업 시작·긴급·재작업)가 같은 함수로 센다(omf-all-around#190).
 * POP 은 그 화면의 기능 플래그가 켜진 공정만 — 재작업 실적(P-04-03)은 실적 입력, W/O 목록(P-02-01)은 작업 시작·자재 투입·실적 입력 중
 * 하나라도(장부 P-113 · 피처 017 T056). 「작업 시작」 저장은 여전히 작업 시작만이다(`terminal-production-scope.ts`).
 */
export async function workOrderListWhere(
  prisma: PrismaService,
  query: WorkOrderListQuery,
  terminal?: TerminalContext,
  /** 목록 조회(`GET /production/work-orders`)만 켠다 — 단말 작업 수는 예전처럼 공정 매핑으로 센다. */
  returnScope = false,
): Promise<Prisma.work_orderWhereInput> {
  // 반납 처리(P-02-16 · `fieldReturn=true`)의 「진행 중」·「마감 · 최종 마감 전」 — 「반납 가능」 단말은 공정 매핑으로 좁히지 않는다(피처 020 계약 §7).
  //   「작업 이력」은 공정 매핑 범위 그대로다 — `fieldReturn` 을 함께 붙여도 공장 전체로 넓어지지 않는다.
  const returnable = returnScope && terminal?.terminalTypeCode === 'POP' && query.workHistory !== true && isFieldReturnListQuery(query)
    && await canReturnMaterial(prisma, terminal);
  const terminalProcessIds = terminal?.terminalTypeCode === 'POP' && !returnable
    ? (await prisma.terminal_process.findMany({
        where: { terminal_id: terminal.terminalId, ...(query.workOrderTypeCode === 'REWORK' ? { can_input_result: true }
          // W/O 목록(P-02-01)은 작업 시작·자재 투입·실적 입력 중 하나라도 켠 공정 — W/O 단위 조회와 같은 범위(피처 017 FR-001 · T056).
          : { OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }] }) },
        select: { process_id: true },
      })).map((row) => row.process_id)
    : undefined;
  const itemQ = query.itemQ?.trim();
  // 작업 이력의 검색어는 생산 LOT 번호로도 찾는다(사용자 결정 2026-12-09) — POP 이 LOT 라벨을 스캔해 그 작업지시를 찾는다. 번호 전체가 같아야 한다.
  const lotWorkOrderIds = query.workHistory === true && query.q !== undefined
    ? (await prisma.lot.findMany({ where: { lot_no: query.q.trim(), source_type_code: WORK_ORDER_LOT_SOURCE }, select: { source_id: true } })).map((lot) => lot.source_id)
    : [];
  const equipmentLineId = query.plannedEquipmentId !== undefined && query.includeUnplannedEquipment === true
    ? (await prisma.equipment.findUnique({ where: { equipment_id: BigInt(query.plannedEquipmentId) }, select: { production_line_id: true } }))?.production_line_id ?? null
    : null;
  const where = buildWorkOrderWhere(query,
    query.includeBomChildren === true && itemQ ? await bomChildItemIds(prisma, itemQ) : [], lotWorkOrderIds, equipmentLineId);
  return terminal === undefined
    ? where
    : { AND: [where, workOrderPlantWhere(terminal.plantId),
        ...(terminalProcessIds === undefined ? []
          : [{ routing_operation: { process_id: { in: terminalProcessIds } } }]),
      ] };
}

/** 현재 배분이 0 보다 큰 슬롯 — 정정으로 0 이 된 슬롯은 마감 때 폐번되므로 실적 없는 슬롯으로 센다. */
async function withResultLots(prisma: PrismaService, lotIds: bigint[]): Promise<bigint[]> {
  const live = await liveAllocatedQty(prisma, lotIds);
  return [...live].filter(([, qty]) => qty.greaterThan(0)).map(([lotId]) => lotId);
}
