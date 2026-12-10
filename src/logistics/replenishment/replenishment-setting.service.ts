import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import { RUN_TIME_PATTERN } from '../../app/policy/operation-policy-rules';
import { plantReplenishmentRunTime } from '../../app/policy/replenishment-run-time';
import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { addDays } from '../../core/calendar/working-day';
import { plantProductionWarehouses } from '../../core/material-issue/production-warehouse';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { ReplenishmentRunning, dateOf } from './replenishment-execution';
import { localClock } from './replenishment-plan';
import { productionWarehousePlant, throwIfAny } from './replenishment-rules';
import { ReplenishmentRunService, ReplenishmentRunView, triggerUserNames, triggerView } from './replenishment-run.service';

/** 계약 `ReplenishmentWarehouseSettingUpdate`. 설정 행이 아직 없는 창고는 `versionNo` 0 으로 보낸다. */
export interface ReplenishmentWarehouseSettingUpdate {
  runTime: string | null;
  versionNo: number;
}

/** 계약 `ReplenishmentAutoUpdate` — 켤 때만 `start`. */
export interface ReplenishmentAutoUpdate {
  enabled: boolean;
  start?: 'TODAY' | 'TOMORROW' | 'NOW';
  versionNo: number;
}

export type WarehouseSettingView = Awaited<ReturnType<ReplenishmentSettingService['warehouseViews']>>[number];

type SettingColumns = Pick<
  Prisma.replenishment_warehouse_settingUncheckedCreateInput,
  'run_time' | 'auto_enabled' | 'auto_from' | 'auto_changed_at' | 'auto_changed_by'
>;

/** 「오늘부터」로 켜려는데 오늘 실행 시각이 지났다 — 그대로 받으면 고르지 않은 실행이 1분 안에 돈다. */
class RunTimePassed extends ContractException {
  constructor(runTime: string) {
    super(HttpStatus.CONFLICT, [
      {
        scope: 'screen',
        code: ERROR_CODE.REPLENISHMENT_RUN_TIME_PASSED,
        message: `오늘 자동 보충 시각(${runTime})이 이미 지났습니다. 지금 한 번 실행하고 내일부터 켤지, 내일부터 켤지 고르세요.`,
      },
    ]);
  }
}

/**
 * 자동 보충 실행 시각(W-02-12 「관리 품목」 머리 · 피처 004 · research R-10). 공장 기본은 운영 정책
 * `REPLENISHMENT_RUN_TIME`(기존 정책 경로로 저장), 창고 시각은 `replenishment_warehouse_setting`(NULL = 공장 기본).
 * 정해진 시각 실행은 창고마다 켜고 끈다(사용자 결정 2026-12-10) — 환경값 `REPLENISHMENT_ENABLED` 는 서버 전체 비상 스위치다.
 */
@Injectable()
export class ReplenishmentSettingService {
  private readonly serverEnabled: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: ReplenishmentRunService,
    config: ConfigService,
  ) {
    this.serverEnabled = config.get<string>('REPLENISHMENT_ENABLED') === 'true';
  }

  async get(plantId: number) {
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw new NotFoundException('없는 공장입니다.');
    const plantDefault = await plantReplenishmentRunTime(this.prisma, plantId, localDate(new Date(), plant.timezone_code));
    const warehouseIds = await plantProductionWarehouses(this.prisma, BigInt(plantId));
    return {
      plantDefaultRunTime: plantDefault.runTime,
      plantDefaultSource: plantDefault.source,
      serverEnabled: this.serverEnabled,
      warehouses: await this.warehouseViews(this.prisma, warehouseIds, plantDefault.runTime),
    };
  }

  async update(tx: Prisma.TransactionClient, warehouseId: number, body: ReplenishmentWarehouseSettingUpdate, appUserId: number): Promise<WarehouseSettingView> {
    const id = BigInt(warehouseId);
    const plantId = await productionWarehousePlant(tx, id, 'warehouseId');
    if (body.runTime !== null && !RUN_TIME_PATTERN.test(body.runTime)) {
      throwIfAny([field('runTime', ERROR_CODE.RANGE, '실행 시각은 HH:MM(00:00~23:59)입니다.')]);
    }
    const now = new Date();
    const before = (await tx.replenishment_warehouse_setting.findUnique({ where: { warehouse_id: id }, select: { run_time: true } }))?.run_time ?? null;
    await save(tx, id, body.versionNo, { run_time: body.runTime }, now, appUserId);
    if (before !== body.runTime) {
      await tx.replenishment_setting_change.create({
        data: { warehouse_id: id, change_code: 'RUN_TIME', run_time_before: before, run_time_after: body.runTime, changed_at: now, changed_by: appUserId },
      });
    }
    const plant = await tx.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const plantDefault = await plantReplenishmentRunTime(tx, plantId, localDate(now, plant.timezone_code));
    return (await this.warehouseViews(tx, [id], plantDefault.runTime))[0];
  }

  /**
   * 정해진 시각 실행을 켜고 끈다. `TODAY` 는 오늘 실행 시각 전에만, `TOMORROW` 는 내일부터, `NOW` 는 지금 실행을 한 번 돌리고
   * 내일부터다 — 오늘부터로 두면 수동 실행은 하루 한 번에 세지 않아 정해진 시각 실행이 곧이어 또 돈다.
   * 지금 실행은 자기 트랜잭션들로 돈다. 같은 창고가 이미 돌고 있으면 켜기만 남기고 `run` 은 null 이다.
   */
  async setAuto(
    tx: Prisma.TransactionClient,
    warehouseId: number,
    body: ReplenishmentAutoUpdate,
    appUserId: number,
  ): Promise<{ warehouse: WarehouseSettingView; run: ReplenishmentRunView | null }> {
    const id = BigInt(warehouseId);
    const plantId = await productionWarehousePlant(tx, id, 'warehouseId');
    throwIfAny(startErrors(body));
    const now = new Date();
    const plant = await tx.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const today = localDate(now, plant.timezone_code);
    const plantDefault = await plantReplenishmentRunTime(tx, plantId, today);
    if (body.start === 'TODAY') {
      const setting = await tx.replenishment_warehouse_setting.findUnique({ where: { warehouse_id: id }, select: { run_time: true } });
      const runTime = setting?.run_time ?? plantDefault.runTime;
      if (localClock(now, plant.timezone_code) >= runTime) throw new RunTimePassed(runTime);
    }
    const autoFrom = body.start === undefined ? null : dateOf(body.start === 'TODAY' ? today : addDays(today, 1));
    await save(tx, id, body.versionNo, { auto_enabled: body.enabled, auto_from: autoFrom, auto_changed_at: now, auto_changed_by: appUserId }, now, appUserId);
    await tx.replenishment_setting_change.create({
      data: {
        warehouse_id: id,
        change_code: body.enabled ? 'AUTO_ON' : 'AUTO_OFF',
        start_code: body.start ?? null,
        auto_from: autoFrom,
        changed_at: now,
        changed_by: appUserId,
      },
    });
    const run = body.start === 'NOW' ? await this.runs.runNow(warehouseId, appUserId).catch(nullIfRunning) : null;
    return { warehouse: (await this.warehouseViews(tx, [id], plantDefault.runTime))[0], run };
  }

  private async warehouseViews(db: Prisma.TransactionClient, warehouseIds: bigint[], plantDefault: string) {
    const [warehouses, settings, runs] = await Promise.all([
      db.warehouse.findMany({
        where: { warehouse_id: { in: warehouseIds } },
        select: { warehouse_id: true, warehouse_code: true, warehouse_name: true },
        orderBy: { warehouse_code: 'asc' },
      }),
      db.replenishment_warehouse_setting.findMany({ where: { warehouse_id: { in: warehouseIds } } }),
      db.replenishment_run.findMany({
        where: { warehouse_id: { in: warehouseIds } },
        orderBy: [{ run_date: 'desc' }, { replenishment_run_id: 'desc' }],
        distinct: ['warehouse_id'],
      }),
    ]);
    const settingOf = new Map(settings.map((row) => [row.warehouse_id, row]));
    const runOf = new Map(runs.map((row) => [row.warehouse_id, row]));
    const names = await triggerUserNames(db, [...runs, ...settings.map((row) => ({ triggered_by: row.auto_changed_by }))]);
    return warehouses.map((warehouse) => {
      const setting = settingOf.get(warehouse.warehouse_id);
      const run = runOf.get(warehouse.warehouse_id);
      const changedBy = setting?.auto_changed_by ?? null;
      return {
        warehouseId: Number(warehouse.warehouse_id),
        warehouseCode: warehouse.warehouse_code,
        warehouseName: warehouse.warehouse_name,
        runTime: setting?.run_time ?? null,
        effectiveRunTime: setting?.run_time ?? plantDefault,
        versionNo: setting?.version_no ?? 0,
        autoEnabled: setting?.auto_enabled ?? false,
        autoFrom: setting?.auto_from?.toISOString().slice(0, 10) ?? null,
        autoChangedAt: setting?.auto_changed_at?.toISOString() ?? null,
        autoChangedByName: changedBy === null ? null : (names.get(changedBy) ?? null),
        lastRun:
          run === undefined
            ? null
            : {
                runDate: run.run_date.toISOString().slice(0, 10),
                status: run.status_code,
                finishedAt: run.finished_at?.toISOString() ?? null,
                createdRequestCount: run.created_request_count,
                ...triggerView(run, names),
              },
      };
    });
  }
}

/** 설정 행 저장 — `versionNo` 0 은 처음 정하는 창고다. 행이 이미 있으면(다른 사람이 먼저 정함) 저장 충돌이다. */
async function save(tx: Prisma.TransactionClient, id: bigint, versionNo: number, columns: Partial<SettingColumns>, now: Date, appUserId: number): Promise<void> {
  if (versionNo === 0) {
    const created = await tx.replenishment_warehouse_setting.createMany({
      data: [{ warehouse_id: id, ...columns, updated_at: now, updated_by: appUserId }],
      skipDuplicates: true,
    });
    assertUpdated(created.count);
    return;
  }
  const updated = await tx.replenishment_warehouse_setting.updateMany({
    where: { warehouse_id: id, version_no: versionNo },
    data: { ...columns, updated_at: now, updated_by: appUserId, version_no: { increment: 1 } },
  });
  assertUpdated(updated.count);
}

/** 켤 때만 `start` — 0시 자동 배포 켜고 끄기도 같은 규칙이다. */
export function startErrors(body: { enabled: boolean; start?: string }): ErrorItem[] {
  if (body.enabled && body.start === undefined) return [field('start', ERROR_CODE.REQUIRED, '켤 때는 시작(start)을 보내야 합니다.')];
  if (!body.enabled && body.start !== undefined) return [field('start', ERROR_CODE.INVALID, '끌 때는 시작(start)을 보내지 않습니다.')];
  return [];
}

function nullIfRunning(error: unknown): null {
  if (error instanceof ReplenishmentRunning) return null;
  throw error;
}
