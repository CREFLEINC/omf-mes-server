import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { ReplenishmentExecution } from './replenishment-execution';
import { productionWarehousePlant } from './replenishment-rules';

export interface ReplenishmentRunQuery {
  plantId: unknown;
  productionWarehouseId?: unknown;
  runDateFrom?: string;
  runDateTo?: string;
  page?: unknown;
  size?: unknown;
}

const RUN_INCLUDE = {
  warehouse: { select: { warehouse_code: true, warehouse_name: true } },
  replenishment_run_line: {
    orderBy: { replenishment_run_line_id: 'asc' },
    include: { item: { select: { item_code: true, item_name: true } }, material_issue_request: { select: { issue_request_no: true } } },
  },
} satisfies Prisma.replenishment_runInclude;

/**
 * 자동 보충 실행 기록(W-02-12 진행 보기 · 피처 004 · US5-10). 보충 시점 이상 품목은 줄이 없고 머리의 검토 수로만 센다.
 * 실행 날짜는 공장 현지 날짜(`run_date`)로 거른다 — 문자열 날짜를 그대로 비교한다.
 */
@Injectable()
export class ReplenishmentRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly execution: ReplenishmentExecution,
  ) {}

  /**
   * 지금 실행(관리웹) — 실행 시각·오늘 실행 여부와 상관없이 이 생산 창고 하나를 지금 시각으로 돌린다. 러너와 같은 판단·요청 생성이다.
   * 실패도 러너처럼 `FAILED` 기록을 남기고 그 기록을 돌려준다.
   */
  async runNow(warehouseId: number, appUserId: number): Promise<ReplenishmentRunView> {
    const id = BigInt(warehouseId);
    const plantId = await productionWarehousePlant(this.prisma, id, 'warehouseId');
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const now = new Date();
    const runId = await this.execution.run(plantId, id, localDate(now, plant.timezone_code), now, { code: 'MANUAL', appUserId });
    if (runId === undefined) throw new InternalServerErrorException('자동 보충 실행 기록을 남기지 못했습니다.');
    const row = await this.prisma.replenishment_run.findUniqueOrThrow({ where: { replenishment_run_id: runId }, include: RUN_INCLUDE });
    return runView(row, await triggerUserNames(this.prisma, [row]));
  }

  async list(query: ReplenishmentRunQuery): Promise<PagedResponse<unknown>> {
    const page = pageRequest({ page: num(query.page), size: num(query.size) });
    const warehouseId = num(query.productionWarehouseId);
    const where: Prisma.replenishment_runWhereInput = {
      warehouse: { plant_id: num(query.plantId) },
      ...(warehouseId === undefined ? {} : { warehouse_id: warehouseId }),
      ...(query.runDateFrom === undefined && query.runDateTo === undefined
        ? {}
        : {
            run_date: {
              ...(query.runDateFrom === undefined ? {} : { gte: new Date(`${query.runDateFrom}T00:00:00.000Z`) }),
              ...(query.runDateTo === undefined ? {} : { lte: new Date(`${query.runDateTo}T00:00:00.000Z`) }),
            },
          }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.replenishment_run.findMany({
        where,
        include: RUN_INCLUDE,
        // 지금 실행은 같은 날 여러 번이다 — 같은 창고·날짜는 나중 실행이 먼저다.
        orderBy: [{ run_date: 'desc' }, { warehouse: { warehouse_code: 'asc' } }, { replenishment_run_id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.replenishment_run.count({ where }),
    ]);
    const names = await triggerUserNames(this.prisma, rows);
    return pagedResponse(
      rows.map((row) => runView(row, names)),
      total,
      page,
    );
  }

  /**
   * 창고 하나의 실행 기록과 설정 변경을 시간 역순으로 섞는다(W-02-12 기록 창 · 사용자 결정 2026-12-10) — 「실행이 안 됐다」를 볼 때
   * 그때 꺼져 있었는지가 한 목록에 보인다. 품목 결과 줄은 싣지 않는다(실행 기록 목록에 있다).
   */
  async history(warehouseId: number, query: { page?: unknown; size?: unknown }): Promise<PagedResponse<unknown>> {
    const id = BigInt(warehouseId);
    await productionWarehousePlant(this.prisma, id, 'warehouseId');
    const page = pageRequest({ page: num(query.page), size: num(query.size) });
    // 같은 순간이면 실행 줄이 먼저다 — 「지금 한 번 실행하고 내일부터」는 켬 기록 뒤에 실행이 시작된다.
    const [rows, runCount, changeCount] = await Promise.all([
      this.prisma.$queryRaw<{ kind: 'RUN' | 'SETTING'; id: bigint }[]>`
        SELECT kind, id FROM (
          SELECT 'RUN' AS kind, replenishment_run_id AS id, started_at AS at FROM logistics.replenishment_run WHERE warehouse_id = ${id}
          UNION ALL
          SELECT 'SETTING', replenishment_setting_change_id, changed_at FROM logistics.replenishment_setting_change WHERE warehouse_id = ${id}
        ) history
        ORDER BY at DESC, kind, id DESC
        LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.replenishment_run.count({ where: { warehouse_id: id } }),
      this.prisma.replenishment_setting_change.count({ where: { warehouse_id: id } }),
    ]);
    const idsOf = (kind: 'RUN' | 'SETTING') => rows.filter((row) => row.kind === kind).map((row) => row.id);
    const [runs, changes] = await Promise.all([
      this.prisma.replenishment_run.findMany({ where: { replenishment_run_id: { in: idsOf('RUN') } } }),
      this.prisma.replenishment_setting_change.findMany({ where: { replenishment_setting_change_id: { in: idsOf('SETTING') } } }),
    ]);
    const names = await triggerUserNames(this.prisma, [...runs, ...changes.map((change) => ({ triggered_by: change.changed_by }))]);
    const runOf = new Map(runs.map((run) => [run.replenishment_run_id, run]));
    const changeOf = new Map(changes.map((change) => [change.replenishment_setting_change_id, change]));
    const nameOf = (userId: bigint | null) => (userId === null ? null : (names.get(userId) ?? null));
    return pagedResponse(
      rows.map((row) => {
        if (row.kind === 'RUN') {
          const run = runOf.get(row.id) as (typeof runs)[number];
          return {
            kind: row.kind, at: run.started_at.toISOString(), userName: nameOf(run.triggered_by), ...NO_SETTING,
            replenishmentRunId: Number(run.replenishment_run_id), triggerCode: run.trigger_code, status: run.status_code,
            createdRequestCount: run.created_request_count, checkedItemCount: run.checked_item_count, errorText: run.error_text,
          };
        }
        const change = changeOf.get(row.id) as (typeof changes)[number];
        return {
          kind: row.kind, at: change.changed_at.toISOString(), userName: nameOf(change.changed_by), ...NO_RUN,
          changeCode: change.change_code, startCode: change.start_code, autoFrom: change.auto_from?.toISOString().slice(0, 10) ?? null,
          runTimeBefore: change.run_time_before, runTimeAfter: change.run_time_after,
        };
      }),
      runCount + changeCount,
      page,
    );
  }
}

/** 기록 줄은 두 종류가 칸을 다 싣는다 — 자기 몫이 아닌 칸은 null. */
const NO_RUN = { replenishmentRunId: null, triggerCode: null, status: null, createdRequestCount: null, checkedItemCount: null, errorText: null };
const NO_SETTING = { changeCode: null, startCode: null, autoFrom: null, runTimeBefore: null, runTimeAfter: null };

export type ReplenishmentRunView = ReturnType<typeof runView>;

/** 계약 `ReplenishmentRun` — 목록과 지금 실행 응답이 같이 쓴다. */
function runView(row: Prisma.replenishment_runGetPayload<{ include: typeof RUN_INCLUDE }>, names: Map<bigint, string>) {
  return {
    replenishmentRunId: Number(row.replenishment_run_id),
    productionWarehouseId: Number(row.warehouse_id),
    productionWarehouseCode: row.warehouse.warehouse_code,
    productionWarehouseName: row.warehouse.warehouse_name,
    runDate: row.run_date.toISOString().slice(0, 10),
    status: row.status_code,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    checkedItemCount: row.checked_item_count,
    createdRequestCount: row.created_request_count,
    errorText: row.error_text,
    ...triggerView(row, names),
    lines: row.replenishment_run_line.map((line) => ({
      itemId: Number(line.item_id),
      itemCode: line.item.item_code,
      itemName: line.item.item_name,
      resultCode: line.result_code,
      usableQty: line.usable_qty.toNumber(),
      requestedQty: line.requested_qty.toNumber(),
      shortageQty: line.shortage_qty.toNumber(),
      issueRequestNo: line.material_issue_request?.issue_request_no ?? null,
      basisCode: line.basis_code,
      demandQty: line.demand_qty.toNumber(),
    })),
  };
}

/** 실행 방식 칸 — 목록과 설정의 `lastRun` 이 같이 쓴다. 지금 실행이면 실행한 계정 이름을 싣는다. */
export function triggerView(row: { trigger_code: string; triggered_by: bigint | null }, names: Map<bigint, string>) {
  return { triggerCode: row.trigger_code, triggeredByUserName: row.triggered_by === null ? null : (names.get(row.triggered_by) ?? null) };
}

export async function triggerUserNames(
  db: Pick<Prisma.TransactionClient, 'app_user'>,
  rows: readonly { triggered_by: bigint | null }[],
): Promise<Map<bigint, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.triggered_by === null ? [] : [row.triggered_by])))];
  if (ids.length === 0) return new Map();
  const users = await db.app_user.findMany({ where: { app_user_id: { in: ids } }, select: { app_user_id: true, user_name: true } });
  return new Map(users.map((user) => [user.app_user_id, user.user_name]));
}

function num(value: unknown): number | undefined {
  return value === undefined || value === '' ? undefined : Number(value);
}
