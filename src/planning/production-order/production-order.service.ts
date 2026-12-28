import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { filter } from '../../common/master';
import { fgKey, resolveFgLocations } from '../../core/erp-warehouse/fg-location';
import { inProcessWarehousesByPlant, isSemiInProcess } from '../../core/erp-warehouse/semi-in-process';
import { PageRequest, PagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { AutoPlanStatus } from './auto-plan';
import { AutoPlanService } from './auto-plan.service';
import { autoWorkOrderStatesOf } from './auto-work-order-state';
import { progressSql, progressStatusCode, progressWhere } from './production-order-progress';
import { PlanQuantities, PlanSupply, planQuantities, planStatusSql } from '../production-plan/plan-quantity';
import { plantScopeFor, scopeSql, scopeWhere, scopedPlantIds } from './production-order-scope';
import { ProductionOrderSort, assertSort, orderByOf, orderSqlOf } from './production-order-sort';
import {
  AUTO_PLAN_DONE_SQL,
  AUTO_PLAN_UNTOUCHED_SQL,
  CONFIRMED_QTY_SQL,
  DRAFT_QTY_SQL,
  OPEN_QTY_SQL,
  PRODUCED_QTY_SQL,
  WRITTEN_OFF_QTY_SQL,
  WorklistReason,
  WorklistReasonCounts,
  WorklistState,
  assertWorklistState,
  worklistFactsJoin,
  worklistReasonCountsSql,
  worklistReasonsOf,
  worklistStateOf,
  worklistStateSql,
} from './production-order-worklist';
import { MasterReason, masterReasonsByTarget } from '../production-plan/master-choice';
import { livePlans, unconfirmBlock } from './order-plan-unconfirm.service';
import { pairKey } from '../production-plan/resource-assign';
import { productionOrderLinkCandidates } from '../../inventory/direct-registration/production-order-link-target';
import {
  ProductionOrderChangeFieldRow,
  ProductionOrderLastChange,
  ProductionOrderRow,
  ProductionOrderView,
  changedFieldsOf,
  productionOrderView,
} from './production-order-view';

interface DerivedRow {
  expanded: number;
  /** 진행 판정(장부 P-133) — 취소 안 된 W/O 수 · 그중 마감(CLOSED) 수. */
  live: number;
  closed: number;
  planned: number;
  acknowledgedAt: Date | null;
  acknowledgedBy: bigint | null;
  acknowledgeDecisionCode: string | null;
}

/** 조회 2건(PR ①) — `:acknowledge`·`:resync` 는 PR ④ 몫이다. */
export interface ProductionOrderListQuery {
  statusCode?: string;
  unacknowledgedOnly?: boolean;
  businessUnitId?: number;
  plantId?: number;
  itemId?: number;
  linkTargetFor?: number;
  /** 재고 직접 등록의 [작업지시 연결] 후보만(클라이언트 성능 점검 S-4). */
  stockDirectRegistrationLinkFor?: number;
  dueDateFrom?: string;
  dueDateTo?: string;
  /** 날짜 형식은 계약 검증에 더해 여기서도 본다 — `2026-02-30` 처럼 달력에 없는 날짜를 거른다. */
  plannedStartDateFrom?: string;
  plannedStartDateTo?: string;
  q?: string;
  includeChildren?: boolean;
  withLastChange?: boolean;
  autoPlanStatus?: AutoPlanStatus;
  /** 「작업지시 목록」 칩(장부 P-142) — 값 하나. */
  worklistState?: string;
  /** 계획 상태 — UNPLANNED·PARTIAL·PLANNED. */
  planStatusCode?: string;
  /** 품목그룹 코드(ERP ITEM_GROUP_CD) 일치. */
  itemGroupCode?: string;
  /** 계약 밖 질의(장부 P-133) — `OPEN`·`COMPLETED`. includeChildren 이면 루트에 건다. */
  progress?: string;
  /** 계획 시작일 · 수신 시각(`receivedAt`) 방향 — `production-order-sort.ts`. */
  sort?: string;
  page?: number;
  size?: number;
}
export interface ProductionOrderDetailQuery {
  withLastChange?: boolean;
}

@Injectable()
export class ProductionOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly autoPlans: AutoPlanService,
    private readonly config: ConfigService,
  ) {}

  /** 사용자 데이터 범위 밖 공장의 오더는 보이지 않는다 — `plantId` 를 범위 밖으로 고르면 403 이다. */
  stockDirectRegistrationCandidates(stockDirectRegistrationId: number): Promise<Prisma.production_orderWhereInput> {
    return productionOrderLinkCandidates(this.prisma, stockDirectRegistrationId);
  }

  async list(query: ProductionOrderListQuery, actorUserId: number, extraWhere?: Prisma.production_orderWhereInput): Promise<PagedResponse<ProductionOrderView>> {
    const scope = await plantScopeFor(this.prisma, actorUserId, query.plantId);
    const page = pageRequest(query);
    const withLastChange = query.withLastChange === true;
    const worklistState = assertWorklistState(query.worklistState);
    const sort = assertSort(query.sort);
    if (query.autoPlanStatus !== undefined || worklistState !== undefined || query.planStatusCode !== undefined) {
      const extra = sqlFilters(query.autoPlanStatus, worklistState, query.planStatusCode);
      return this.listBySql(query, scope, extra, sort, page, withLastChange);
    }
    const base: Prisma.production_orderWhereInput = { AND: [buildWhere(query), scopeWhere(scope), { linked_internal_order_id: null }, ...(extraWhere ? [extraWhere] : [])] };
    const where = query.unacknowledgedOnly === true ? await this.excludeAcknowledged(base) : base;
    if (query.includeChildren === true) return this.listWithChildren(where, scope, sort, page, withLastChange);

    const [rows, total] = await Promise.all([
      this.prisma.production_order.findMany({ where, orderBy: orderByOf(sort), skip: page.skip, take: page.take }),
      this.prisma.production_order.count({ where }),
    ]);
    return { items: await this.viewsOf(rows, withLastChange), page: { page: page.page, size: page.size, total } };
  }

  /** 없거나 범위 밖이면 404 다(계약 선언) — 범위 밖 오더의 존재를 드러내지 않는다. */
  async detail(id: number, query: ProductionOrderDetailQuery, actorUserId: number) {
    const ids = await scopedPlantIds(this.prisma, actorUserId);
    const row = await this.prisma.production_order.findFirst({
      where: { production_order_id: id, ...scopeWhere(ids) },
      include: { plant: { select: { timezone_code: true } } },
    });
    if (!row) throw new NotFoundException('없는 ERP W/O 입니다.');
    const detail = await this.rowDetail(row, query);
    const [plans, works] = await Promise.all([
      this.prisma.production_plan.findMany({ where: { production_order_id: id, status_code: 'CONFIRMED' }, select: { production_plan_id: true, created_automatically: true } }),
      this.prisma.work_order.findMany({ where: { production_plan: { production_order_id: id } }, select: { work_order_id: true, status_code: true, production_plan_id: true } }),
    ]);
    const statuses = works.map((work) => ({ id: work.work_order_id, status: work.status_code, planId: work.production_plan_id }));
    const unconfirmPlansBlock = await unconfirmBlock(this.prisma, row, livePlans(plans, statuses), statuses);
    return { ...detail, view: { ...detail.view, unconfirmPlansBlock } };
  }

  /** 범위 밖이면 404 — 단건을 다루는 쓰기 진입점(`:auto-plan`·`:acknowledge`·`:resync`)이 멱등 처리보다 먼저 부른다. */
  async assertInScope(id: number, actorUserId: number): Promise<void> {
    const ids = await scopedPlantIds(this.prisma, actorUserId);
    const found = await this.prisma.production_order.count({
      where: { production_order_id: id, ...scopeWhere(ids) },
    });
    if (found === 0) throw new NotFoundException('없는 ERP W/O 입니다.');
  }

  /** 범위를 보지 않는다 — 방금 이 요청이 쓴 오더를 응답으로 다시 읽을 때만 쓴다. */
  async detailOf(id: number, query: ProductionOrderDetailQuery): Promise<{ view: ProductionOrderView; versionNo: number }> {
    const row = await this.prisma.production_order.findUnique({ where: { production_order_id: id } });
    if (!row) throw new NotFoundException('없는 ERP W/O 입니다.');
    return this.rowDetail(row, query);
  }

  private async rowDetail(row: ProductionOrderRow, query: ProductionOrderDetailQuery): Promise<{ view: ProductionOrderView; versionNo: number }> {
    const [view] = await this.viewsOf([row], query.withLastChange === true);
    return { view, versionNo: row.version_no };
  }

  /** §5-3 — 루트로 total·페이지를 세고 재귀 CTE 로 하위를 붙인다. 하위엔 조건 필터는 다시 안 걸고 데이터 범위만 다시 건다. */
  private async listWithChildren(
    where: Prisma.production_orderWhereInput,
    scope: bigint[] | null,
    sort: ProductionOrderSort,
    page: PageRequest,
    withLastChange: boolean,
  ): Promise<PagedResponse<ProductionOrderView>> {
    const rootWhere = { AND: [where, { parent_production_order_id: null }] };
    const [total, rootRows] = await Promise.all([
      this.prisma.production_order.count({ where: rootWhere }),
      this.prisma.production_order.findMany({
        where: rootWhere,
        orderBy: orderByOf(sort),
        skip: page.skip,
        take: page.take,
        select: { production_order_id: true },
      }),
    ]);
    const meta = { page: page.page, size: page.size, total };
    return this.withDescendants(rootRows.map((r) => r.production_order_id), scope, meta, withLastChange);
  }

  private async withDescendants(
    rootIds: bigint[],
    scope: bigint[] | null,
    meta: PagedResponse<ProductionOrderView>['page'],
    withLastChange: boolean,
  ): Promise<PagedResponse<ProductionOrderView>> {
    if (rootIds.length === 0) return { items: [], page: meta };

    const descendants = await this.prisma.$queryRaw<{ production_order_id: bigint }[]>(Prisma.sql`
      WITH RECURSIVE t AS (
        SELECT production_order_id, parent_production_order_id, bom_level FROM planning.production_order
         WHERE production_order_id IN (${Prisma.join(rootIds)})
        UNION ALL
        SELECT c.production_order_id, c.parent_production_order_id, c.bom_level FROM planning.production_order c
          JOIN t ON c.parent_production_order_id = t.production_order_id)
      SELECT production_order_id FROM t`);
    const rows = await this.prisma.production_order.findMany({
      where: { production_order_id: { in: descendants.map((d) => d.production_order_id) }, ...scopeWhere(scope) },
      orderBy: [{ bom_level: 'asc' }, { production_order_id: 'asc' }],
    });
    // 루트는 쪽을 고른 정렬 그대로 앞에 선다 — 하위는 그 뒤에 레벨 → id 순이다.
    const rank = new Map(rootIds.map((id, index) => [id, index]));
    const rankOf = (row: ProductionOrderRow): number => rank.get(row.production_order_id) ?? rootIds.length;
    rows.sort((a, b) => rankOf(a) - rankOf(b));
    return { items: await this.viewsOf(rows, withLastChange), page: meta };
  }

  /** §5-2 — 「확인됨」 집합을 `notIn` 으로 뺀다. 빈 집합이면 조건을 안 건다. */
  private async excludeAcknowledged(base: Prisma.production_orderWhereInput): Promise<Prisma.production_orderWhereInput> {
    const rows = await this.prisma.$queryRaw<{ production_order_id: bigint }[]>(Prisma.sql`
      SELECT DISTINCT a.production_order_id FROM production.production_order_acknowledgement a
        JOIN planning.production_order o USING (production_order_id)
       WHERE a.acknowledged_at IS NOT NULL
         AND (o.last_change_received_at IS NULL OR a.acknowledged_at >= o.last_change_received_at)`);
    const ids = rows.map((r) => r.production_order_id);
    return ids.length === 0 ? base : { AND: [base, { production_order_id: { notIn: ids } }] };
  }

  /**
   * 자동 계획 상태·작업지시 목록 칩은 확정 계획 수량 합과 W/O 상태를 봐야 해 Prisma where 로 못 건다 — 이 필터가 오면 같은 조건을
   * SQL 로 써서 페이지 id 만 뽑는다(정렬·건수가 SQL 에서 정해진다). ⛔ 조건에 맞는 id 전부를 바인드로 넘기지 않는다(오더가 쌓이면 바인드
   * 한도를 넘는다). 자동 계획 이유(`reasons`)는 거르지 않는다 — 상태만 거른다.
   */
  private async listBySql(
    query: ProductionOrderListQuery,
    scope: bigint[] | null,
    extra: Prisma.Sql[],
    sort: ProductionOrderSort,
    page: PageRequest,
    withLastChange: boolean,
  ): Promise<PagedResponse<ProductionOrderView>> {
    const conditions = [Prisma.sql`o.linked_internal_order_id IS NULL`, ...filterSql(query), ...scopeSql(scope), ...extra];
    if (query.includeChildren === true) conditions.push(Prisma.sql`o.parent_production_order_id IS NULL`);
    const from = Prisma.sql`FROM planning.production_order o ${worklistFactsJoin()} WHERE ${Prisma.join(conditions, ' AND ')}`;
    // 건수를 같은 문장에서 센다 — 두 번 물으면 오더 전체를 두 번 모은다. 행이 없는 뒤쪽 페이지만 건수를 따로 묻는다.
    const idRows = await this.prisma.$queryRaw<{ production_order_id: bigint; total: number }[]>(Prisma.sql`
      SELECT o.production_order_id, count(*) OVER ()::int AS total ${from}
       ${orderSqlOf(sort)}
       LIMIT ${page.take} OFFSET ${page.skip}`);
    const total = idRows.length > 0 || page.skip === 0 ? (idRows[0]?.total ?? 0)
      : (await this.prisma.$queryRaw<{ total: number }[]>(Prisma.sql`SELECT count(*)::int AS total ${from}`))[0].total;
    const ids = idRows.map((r) => r.production_order_id);
    const meta = { page: page.page, size: page.size, total };
    if (query.includeChildren === true) return this.withDescendants(ids, scope, meta, withLastChange);

    const rows = ids.length === 0 ? [] : await this.prisma.production_order.findMany({ where: { production_order_id: { in: ids } } });
    const byId = new Map(rows.map((row) => [row.production_order_id, row]));
    return { items: await this.viewsOf(ids.map((id) => byId.get(id) as ProductionOrderRow), withLastChange), page: meta };
  }

  /** 페이지 파생 — 집계 2칸 + 확인 3칸을 한 쿼리로, (요청 시) 변경 이력을 더한다. 행마다 돌지 않는다. */
  private async viewsOf(rows: ProductionOrderRow[], withLastChange: boolean): Promise<ProductionOrderView[]> {
    const ids = rows.map((r) => r.production_order_id);
    const autoEnabled = this.config.get<string>('AUTO_WORK_ORDER_ENABLED') === 'true';
    const [derived, changes, autoPlans, worklist, quantities, itemGroups, storage, autoWorkOrders] = await Promise.all([
      this.derivedOf(ids),
      withLastChange ? this.lastChangesOf(rows) : Promise.resolve(new Map<bigint, ProductionOrderLastChange>()),
      this.autoPlans.viewsOf(rows),
      this.worklistStatesOf(rows),
      this.quantitiesOf(rows),
      this.itemGroupsOf(rows),
      resolveFgLocations(this.prisma, rows.map((row) => ({ plantId: row.plant_id, erpCode: row.erp_storage_location_code }))),
      autoWorkOrderStatesOf(this.prisma, rows, autoEnabled),
    ]);
    const semi = rows.filter((row) => isSemiInProcess({ itemTypeCode: itemGroups.get(row.item_id)?.typeCode ?? '', createdAutomatically: false }));
    const semiIds = new Set(semi.map((row) => row.production_order_id));
    const inProcess = await inProcessWarehousesByPlant(this.prisma, semi.map((row) => row.plant_id));
    return rows.map((row) => {
      const fg = storage.get(fgKey({ plantId: row.plant_id, erpCode: row.erp_storage_location_code }));
      const d = derived.get(row.production_order_id);
      return productionOrderView(row, {
        expandedWorkOrderCount: d?.expanded ?? 0,
        plannedWorkOrderCount: d?.planned ?? 0,
        progressStatusCode: progressStatusCode(row.status_code, d?.live ?? 0, d?.closed ?? 0),
        acknowledgement: d?.acknowledgedAt === null || d?.acknowledgedAt === undefined ? undefined : { acknowledgedAt: d.acknowledgedAt, acknowledgedBy: d.acknowledgedBy, acknowledgeDecisionCode: d.acknowledgeDecisionCode },
        lastChange: changes.get(row.production_order_id),
        autoPlan: autoPlans.get(row.production_order_id) ?? null,
        worklistState: worklist.get(row.production_order_id)?.state,
        worklistReasons: worklist.get(row.production_order_id)?.reasons,
        masterDataReasons: worklist.get(row.production_order_id)?.masterDataReasons,
        releasePendingWorkOrderCount: worklist.get(row.production_order_id)?.pending,
        liveWorkOrderCount: worklist.get(row.production_order_id)?.live,
        quantities: quantities.get(row.production_order_id),
        itemGroup: itemGroups.get(row.item_id),
        erpStorageWarehouse: fg?.kind === 'ERP_STORAGE_LOCATION' ? fg.warehouse : undefined,
        inProcessWarehouse: semiIds.has(row.production_order_id) ? inProcess.get(row.plant_id) : undefined,
        autoWorkOrder: autoWorkOrders.get(row.production_order_id),
      });
    });
  }

  /**
   * §5-1(집계 2칸) + §2-3(확인 3칸, `acknowledged_at` 최대 1행)을 한 쿼리로 낸다 — 행마다 돌지 않는다.
   * ⛔ 두 그룹 서브쿼리 «안»에도 `IN` 을 건다 — 바깥 `WHERE o.production_order_id IN (…)` 은 그쪽으로
   * 내려가지 않아(EXPLAIN 실측) 상세 한 건 조회가 `production.work_order` 전건을 집계했다.
   */
  private async derivedOf(ids: bigint[]): Promise<Map<bigint, DerivedRow>> {
    const map = new Map<bigint, DerivedRow>();
    if (ids.length === 0) return map;
    // ⛔ 확인 3칸은 별칭이 필요하다 — `DerivedRow` 가 camelCase 라 스네이크 이름 그대로면 늘
    //    undefined 가 되어 확인 3칸이 응답에서 통째로 빠진다(PR ④ e2e 15 가 잡았다).
    const rows = await this.prisma.$queryRaw<({ production_order_id: bigint } & DerivedRow)[]>(Prisma.sql`
      SELECT o.production_order_id, COALESCE(ewo.n, 0)::int AS expanded,
             COALESCE(ewo.live, 0)::int AS live, COALESCE(ewo.closed, 0)::int AS closed, COALESCE(pwo.n, 0)::int AS planned,
             ack.acknowledged_at AS "acknowledgedAt", ack.acknowledged_by AS "acknowledgedBy",
             ack.acknowledge_decision_code AS "acknowledgeDecisionCode"
        FROM planning.production_order o
        LEFT JOIN (SELECT p.production_order_id, count(*) n,
                          count(*) FILTER (WHERE w.status_code <> 'CANCELLED') live,
                          count(*) FILTER (WHERE w.status_code = 'CLOSED') closed
                     FROM production.work_order w
                     JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
                    WHERE p.production_order_id IN (${Prisma.join(ids)}) GROUP BY 1) ewo
          ON ewo.production_order_id = o.production_order_id
        LEFT JOIN (SELECT p.production_order_id, sum(oc.cnt) n FROM planning.production_plan p
                     LEFT JOIN (SELECT routing_id, count(*) cnt FROM planning.routing_operation GROUP BY 1) oc
                       ON oc.routing_id = p.routing_id
                    WHERE p.production_order_id IN (${Prisma.join(ids)}) GROUP BY 1) pwo
          ON pwo.production_order_id = o.production_order_id
        LEFT JOIN LATERAL (SELECT acknowledged_at, acknowledged_by, acknowledge_decision_code
                              FROM production.production_order_acknowledgement
                             WHERE production_order_id = o.production_order_id AND acknowledged_at IS NOT NULL
                             ORDER BY acknowledged_at DESC LIMIT 1) ack ON true
       WHERE o.production_order_id IN (${Prisma.join(ids)})`);
    for (const row of rows) map.set(row.production_order_id, row);
    return map;
  }

  /** 만든 수량·만들 예정·소멸·작성 수량은 목록 필터(`planStatusSql`)와 같은 묶음에서 읽고, 잔량·상태는 같은 정의의 순수 함수로 낸다. */
  private async quantitiesOf(rows: ProductionOrderRow[]): Promise<Map<bigint, PlanQuantities & PlanSupply>> {
    if (rows.length === 0) return new Map();
    const ids = rows.map((r) => r.production_order_id);
    const sums = await this.prisma.$queryRaw<{ production_order_id: bigint; confirmed: Prisma.Decimal; draft: Prisma.Decimal; produced: Prisma.Decimal; to_make: Prisma.Decimal; written_off: Prisma.Decimal }[]>(Prisma.sql`
      SELECT o.production_order_id, ${CONFIRMED_QTY_SQL} AS confirmed, ${DRAFT_QTY_SQL} AS draft,
             ${PRODUCED_QTY_SQL} AS produced, ${OPEN_QTY_SQL} AS to_make, ${WRITTEN_OFF_QTY_SQL} AS written_off
        FROM planning.production_order o ${worklistFactsJoin(ids)} WHERE o.production_order_id IN (${Prisma.join(ids)})`);
    const orderQty = new Map(rows.map((row) => [row.production_order_id, row.order_qty]));
    return new Map(sums.map((sum) => [
      sum.production_order_id,
      {
        ...planQuantities(new Prisma.Decimal(orderQty.get(sum.production_order_id) as Prisma.Decimal), new Prisma.Decimal(sum.confirmed), new Prisma.Decimal(sum.draft)),
        producedQty: new Prisma.Decimal(sum.produced),
        openQty: new Prisma.Decimal(sum.to_make),
        writtenOffQty: new Prisma.Decimal(sum.written_off),
      },
    ]));
  }

  private async itemGroupsOf(rows: ProductionOrderRow[]): Promise<Map<bigint, { code?: string; name?: string; typeCode: string }>> {
    if (rows.length === 0) return new Map();
    const items = await this.prisma.item.findMany({
      where: { item_id: { in: [...new Set(rows.map((row) => row.item_id))] } },
      select: { item_id: true, erp_item_group_code: true, erp_item_group_name: true, item_type_code: true },
    });
    return new Map(items.map((item) => [item.item_id, {
      code: item.erp_item_group_code ?? undefined, name: item.erp_item_group_name ?? undefined, typeCode: item.item_type_code,
    }]));
  }

  /**
   * 페이지의 칩 판정·조치 필요 까닭·W/O 수 — 목록 필터(`worklistStateSql`)와 같은 조각으로 센 값에서 판정한다.
   * 계획 전 오더에는 계획을 막는 기준정보(`masterDataReasons`)를 싣는다 — 라인·4M 은 제안에서만 본다.
   */
  private async worklistStatesOf(
    rows: ProductionOrderRow[],
  ): Promise<Map<bigint, { state: WorklistState; reasons?: WorklistReason[]; masterDataReasons?: MasterReason[]; pending: number; live: number }>> {
    if (rows.length === 0) return new Map();
    const ids = rows.map((row) => row.production_order_id);
    const counted = await this.prisma.$queryRaw<({ production_order_id: bigint } & WorklistReasonCounts)[]>(Prisma.sql`
      SELECT o.production_order_id, ${worklistReasonCountsSql()}
        FROM planning.production_order o ${worklistFactsJoin(ids)} WHERE o.production_order_id IN (${Prisma.join(ids)})`);
    const states = new Map(counted.map((row) => [row.production_order_id, worklistStateOf(row)]));
    const rowOf = new Map(rows.map((row) => [row.production_order_id, row]));
    const targetOf = (orderId: bigint) => {
      const row = rowOf.get(orderId) as ProductionOrderRow;
      return { plantId: row.plant_id, itemId: row.item_id };
    };
    const masters = await masterReasonsByTarget(
      this.prisma,
      counted.filter((row) => states.get(row.production_order_id) === 'BEFORE_PLAN').map((row) => targetOf(row.production_order_id)),
    );
    return new Map(counted.map((row) => {
      const state = states.get(row.production_order_id) as WorklistState;
      const target = targetOf(row.production_order_id);
      const blocking = state === 'BEFORE_PLAN' ? masters.get(pairKey(target.plantId, target.itemId)) : undefined;
      return [row.production_order_id, {
        state,
        reasons: worklistReasonsOf(state, row),
        masterDataReasons: blocking === undefined || blocking.length === 0 ? undefined : blocking,
        pending: row.pending,
        live: row.live,
      }];
    }));
  }

  /** §5-4 — `withLastChange=true` 일 때만. `last_change_received_at` 이 널이면 지도에 없다(키 생략). */
  private async lastChangesOf(rows: ProductionOrderRow[]): Promise<Map<bigint, ProductionOrderLastChange>> {
    const map = new Map<bigint, ProductionOrderLastChange>();
    const withChange = rows.filter((r) => r.last_change_received_at !== null);
    if (withChange.length === 0) return map;

    const fields = await this.prisma.production_order_change_field.findMany({
      where: { production_order_id: { in: withChange.map((r) => r.production_order_id) } },
    });
    const byOrder = new Map<bigint, ProductionOrderChangeFieldRow[]>();
    for (const f of fields) byOrder.set(f.production_order_id, [...(byOrder.get(f.production_order_id) ?? []), f]);

    const codes = new Set<string>();
    for (const row of withChange) {
      for (const f of byOrder.get(row.production_order_id) ?? []) {
        if (f.field_code !== 'STATUS_CODE') continue;
        codes.add(row.status_code);
        if (f.before_status_code !== null) codes.add(f.before_status_code);
      }
    }
    // 상태 표시명 — `mdm.code_value` 를 페이지 단위 1쿼리로. 못 찾으면 코드 그대로.
    const nameRows =
      codes.size === 0
        ? []
        : await this.prisma.code_value.findMany({
            where: { code: { in: [...codes] }, code_group: { group_code: 'PRODUCTION_ORDER_STATUS' } },
            select: { code: true, code_name: true },
          });
    const names = new Map(nameRows.map((v) => [v.code, v.code_name]));
    const statusName = (code: string): string => names.get(code) ?? code;

    for (const row of withChange) {
      map.set(row.production_order_id, {
        receivedAt: (row.last_change_received_at as Date).toISOString(),
        changedFields: changedFieldsOf(byOrder.get(row.production_order_id) ?? [], row, statusName),
      });
    }
    return map;
  }
}

/**
 * `buildWhere` + `unacknowledgedOnly` 를 SQL 로 — `listBySql` 만 쓴다. ⛔ 목록 필터를 늘리면 두 곳을 함께 고친다.
 * 「P/O 번호 검색」은 대소문자를 가리지 않는 부분일치다.
 */
function filterSql(query: ProductionOrderListQuery): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  if (query.statusCode !== undefined) conditions.push(Prisma.sql`o.status_code = ${query.statusCode}`);
  if (query.businessUnitId !== undefined) conditions.push(Prisma.sql`o.business_unit_id = ${BigInt(query.businessUnitId)}`);
  if (query.plantId !== undefined) conditions.push(Prisma.sql`o.plant_id = ${BigInt(query.plantId)}`);
  if (query.itemId !== undefined) conditions.push(Prisma.sql`o.item_id = ${BigInt(query.itemId)}`);
  if (query.dueDateFrom !== undefined) conditions.push(Prisma.sql`o.due_date >= ${query.dueDateFrom}::date`);
  if (query.dueDateTo !== undefined) conditions.push(Prisma.sql`o.due_date <= ${query.dueDateTo}::date`);
  if (query.plannedStartDateFrom !== undefined) {
    dateQuery('plannedStartDateFrom', query.plannedStartDateFrom);
    conditions.push(Prisma.sql`o.planned_start_date >= ${query.plannedStartDateFrom}::date`);
  }
  if (query.plannedStartDateTo !== undefined) {
    dateQuery('plannedStartDateTo', query.plannedStartDateTo);
    conditions.push(Prisma.sql`o.planned_start_date <= ${query.plannedStartDateTo}::date`);
  }
  if (query.itemGroupCode !== undefined) {
    conditions.push(Prisma.sql`o.item_id IN (SELECT i.item_id FROM mdm.item i WHERE i.erp_item_group_code = ${query.itemGroupCode})`);
  }
  if (query.q !== undefined) conditions.push(Prisma.sql`(strpos(lower(o.production_order_no), lower(${query.q})) > 0 OR (o.is_mes_internal AND strpos(lower(o.erp_order_no), lower(${query.q})) > 0))`);
  if (query.unacknowledgedOnly === true) {
    conditions.push(Prisma.sql`NOT EXISTS (
      SELECT 1 FROM production.production_order_acknowledgement a
       WHERE a.production_order_id = o.production_order_id AND a.acknowledged_at IS NOT NULL
         AND (o.last_change_received_at IS NULL OR a.acknowledged_at >= o.last_change_received_at))`);
  }
  const progress = progressSql(query.progress);
  if (progress !== undefined) conditions.push(progress);
  return conditions;
}

function sqlFilters(autoPlanStatus: AutoPlanStatus | undefined, worklistState: WorklistState | undefined, planStatusCode: string | undefined): Prisma.Sql[] {
  return [
    ...(planStatusCode === undefined ? [] : [Prisma.sql`(o.status_code <> 'CANCELLED' AND (${planStatusSql(CONFIRMED_QTY_SQL, DRAFT_QTY_SQL)}) = ${planStatusCode})`]),
    ...(autoPlanStatus === undefined ? [] : [autoPlanStatusSql(autoPlanStatus)]),
    ...(worklistState === undefined ? [] : [Prisma.sql`(${worklistStateSql()}) = ${worklistState}`]),
  ];
}

/** `AutoPlanService.viewsOf` 와 같은 판정 — 취소된 오더와 시도도 계획도 없는 오더는 상태가 없다. 조각은 칩 판정과 같이 쓴다. */
function autoPlanStatusSql(status: AutoPlanStatus): Prisma.Sql {
  if (status === 'DONE') return Prisma.sql`(o.status_code <> 'CANCELLED' AND ${AUTO_PLAN_DONE_SQL})`;
  return Prisma.sql`(o.status_code <> 'CANCELLED' AND NOT (${AUTO_PLAN_DONE_SQL}) AND NOT ${AUTO_PLAN_UNTOUCHED_SQL})`;
}

function buildWhere(query: ProductionOrderListQuery): Prisma.production_orderWhereInput {
  return {
    ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
    ...filter('business_unit_id', query.businessUnitId),
    ...filter('plant_id', query.plantId),
    ...filter('item_id', query.itemId),
    ...(query.itemGroupCode === undefined ? {} : { item: { erp_item_group_code: query.itemGroupCode } }),
    ...dueDateWhere(query.dueDateFrom, query.dueDateTo),
    ...plannedStartDateWhere(query.plannedStartDateFrom, query.plannedStartDateTo),
    // 「P/O 번호 검색」(계약) — 부분일치.
    ...(query.q === undefined ? {} : { OR: [
      { production_order_no: { contains: query.q, mode: Prisma.QueryMode.insensitive } },
      { is_mes_internal: true, erp_order_no: { contains: query.q, mode: Prisma.QueryMode.insensitive } },
    ] }),
    ...progressWhere(query.progress),
  };
}

/** 계획 시작일도 `@db.Date` 다 — 납기와 같이 비교한다. */
function plannedStartDateWhere(from?: string, to?: string): Prisma.production_orderWhereInput {
  if (from === undefined && to === undefined) return {};
  return {
    planned_start_date: {
      ...(from === undefined ? {} : { gte: dateQuery('plannedStartDateFrom', from) }),
      ...(to === undefined ? {} : { lte: dateQuery('plannedStartDateTo', to) }),
    },
  };
}

/** `2026-02-30` 은 `Date` 가 3월 2일로 넘기므로 되돌려 같은지 본다. */
function dateQuery(field: string, value: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)) {
    return date;
  }
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'field', field, code: ERROR_CODE.INVALID, message: 'YYYY-MM-DD 형식입니다.' },
  ]);
}

/** `due_date` 는 `@db.Date` 다 — 타임존 캐스팅 없이 그대로 비교한다(CLAUDE.md). */
function dueDateWhere(from?: string, to?: string): Prisma.production_orderWhereInput {
  if (from === undefined && to === undefined) return {};
  return {
    due_date: {
      ...(from === undefined ? {} : { gte: new Date(`${from}T00:00:00.000Z`) }),
      ...(to === undefined ? {} : { lte: new Date(`${to}T00:00:00.000Z`) }),
    },
  };
}
