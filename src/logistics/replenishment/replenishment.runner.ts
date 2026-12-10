import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { plantReplenishmentRunTime } from '../../app/policy/replenishment-run-time';
import { plantProductionWarehouses } from '../../core/material-issue/production-warehouse';
import { ReplenishmentCreator } from '../../core/material-issue/replenishment-create';
import { NumberingService } from '../../core/numbering';
import { SyncLease } from '../../integration/erp/sync-lease';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { ReplenishmentExecution, dateOf, messageOf } from './replenishment-execution';
import { isDue, localClock } from './replenishment-plan';

export const REPLENISHMENT_LEASE = 'production-warehouse-replenishment';
/** 60초 주기 — 실행 시각 뒤 1분 안에 돈다. 003 배포 러너와 같은 골격이다. */
export const REPLENISHMENT_TICK_MS = 60_000;
/** 부팅 직후 바로 돌지 않는다 — 헬스체크가 먼저 통과해야 블루-그린 전환이 된다. */
export const REPLENISHMENT_STARTUP_DELAY_MS = 10_000;
/** 정해진 시각 실행 — 실행 기록의 기본값이고, (창고, 날짜) 부분 유일이 이 값에만 걸린다. */
export const SCHEDULED = 'SCHEDULED';
/** 리스 연장 간격 — TTL(120초)보다 넉넉히 짧게(003 배포 러너와 같다). */
const LEASE_EXTEND_MS = 30_000;

/**
 * 자동 보충 러너(피처 004 · US5 · research R-10). 회차마다 공장 현지 날짜·시각을 구해, 실행 시각이 지났고 오늘 정해진 시각
 * 기록이 없는 생산 창고를 처리한다. 창고마다 한 트랜잭션 — 실행 기록(UNIQUE(창고, 날짜) · SCHEDULED 만)·요청·결과 줄을 함께 넣어, 두 러너가
 * 같이 돌아도 UNIQUE 가 하나만 남기고(SC-005), 재시작 뒤 같은 날은 기록이 있어 다시 돌지 않으며 지난날은 보지 않는다(FR-034).
 * 창고 단위 실패는 별도 트랜잭션으로 `FAILED` 를 남기고 다음 창고로 간다 — 그날은 다시 돌지 않는다(plan 확인할 것 6).
 * 시각은 `tick(now)` 로만 받는다 — 검사가 시각을 움직인다.
 */
export class ReplenishmentRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ReplenishmentRunner.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  private leaseExtendedAt = 0;
  private readonly execution: ReplenishmentExecution;

  constructor(
    private readonly enabled: boolean,
    private readonly prisma: PrismaService,
    private readonly lease: Pick<SyncLease, 'acquire' | 'release'>,
    creator: Pick<ReplenishmentCreator, 'write'>,
    numbering: Pick<NumberingService, 'nextMany'>,
  ) {
    this.execution = new ReplenishmentExecution(prisma, creator, numbering);
  }

  onApplicationBootstrap(): void {
    if (this.enabled) this.schedule(REPLENISHMENT_STARTUP_DELAY_MS);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.running;
    if (!this.enabled) return;
    await this.lease.release().catch((error: unknown) => this.logger.warn(`리스 반납 실패 — ${messageOf(error)}`));
  }

  private schedule(delayMs: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.running = this.tick()
        .then(() => undefined)
        .catch((error: unknown) => this.logger.warn(`자동 보충 회차 실패 — ${messageOf(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule(REPLENISHMENT_TICK_MS);
        });
    }, delayMs);
  }

  /** 한 회차. 실행한 창고 수를 낸다(성공·실패 모두). 검사는 이것을 직접 부른다. */
  async tick(now: Date = new Date()): Promise<number> {
    if (!(await this.lease.acquire().catch(() => false))) return 0;
    this.leaseExtendedAt = Date.now();
    const plants = await this.prisma.plant.findMany({ where: { is_active: true }, select: { plant_id: true, timezone_code: true } });
    let ran = 0;
    for (const plant of plants) {
      if (this.stopping) break;
      ran += await this.runPlant(plant.plant_id, plant.timezone_code, now);
    }
    return ran;
  }

  private async runPlant(plantId: bigint, timezone: string, now: Date): Promise<number> {
    const warehouseIds = await plantProductionWarehouses(this.prisma, plantId);
    if (warehouseIds.length === 0) return 0;
    const today = localDate(now, timezone);
    const clock = localClock(now, timezone);
    const [plantDefault, settings, runs] = await Promise.all([
      plantReplenishmentRunTime(this.prisma, plantId, today),
      this.prisma.replenishment_warehouse_setting.findMany({ where: { warehouse_id: { in: warehouseIds } } }),
      // 수동 실행(MANUAL)은 세지 않는다 — 그날 지금 실행을 했어도 정해진 시각 실행은 한 번 돈다(들어오는 중인 양은 decide 가 뺀다).
      this.prisma.replenishment_run.findMany({
        where: { warehouse_id: { in: warehouseIds }, run_date: dateOf(today), trigger_code: SCHEDULED },
        select: { warehouse_id: true },
      }),
    ]);
    const runTimeOf = new Map(settings.map((s) => [s.warehouse_id, s.run_time]));
    // 창고마다 켠 것만 돈다(사용자 결정 2026-12-10) — 설정 행이 없으면 꺼짐, 「내일부터」로 켠 창고는 오늘 돌지 않는다.
    const switchedOn = new Set(
      settings.filter((s) => s.auto_enabled && s.auto_from !== null && s.auto_from.toISOString().slice(0, 10) <= today).map((s) => s.warehouse_id),
    );
    const ranToday = new Set(runs.map((r) => r.warehouse_id));
    let ran = 0;
    for (const warehouseId of warehouseIds) {
      if (this.stopping) break;
      if (!switchedOn.has(warehouseId)) continue;
      if (!isDue(clock, runTimeOf.get(warehouseId) ?? plantDefault.runTime, ranToday.has(warehouseId))) continue;
      // 30초마다 리스를 늘린다 — 남이 가져갔으면 이 회차를 접는다(다른 인스턴스가 이어 돈다).
      if (!(await this.keepLease())) break;
      if ((await this.execution.run(plantId, warehouseId, today, now)) !== undefined) ran += 1;
    }
    return ran;
  }

  private async keepLease(): Promise<boolean> {
    if (Date.now() - this.leaseExtendedAt < LEASE_EXTEND_MS) return true;
    if (!(await this.lease.acquire().catch(() => false))) return false;
    this.leaseExtendedAt = Date.now();
    return true;
  }
}
