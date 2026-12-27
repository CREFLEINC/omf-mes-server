import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { SyncLease } from '../../integration/erp/sync-lease';
import { localClock } from '../../logistics/replenishment/replenishment-plan';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureMonthPartitions } from './month-partitions';
import {
  PURGE_BATCH_SIZE, Proceed, StepOutcome, purgeClientEvents, purgeExpiredIdempotency, purgeInboundMessages, purgeNotifications,
} from './retention-purge';
import { recordTableSizes } from './table-sizes';

export const NIGHTLY_MAINTENANCE_LEASE = 'nightly-maintenance';
/** 60초 주기 — 창에 든 뒤 1분 안에 돈다. 다른 러너와 같은 골격이다. */
export const NIGHTLY_MAINTENANCE_TICK_MS = 60_000;
/** 부팅 직후 바로 돌지 않는다 — 헬스체크가 먼저 통과해야 블루-그린 전환이 된다. */
const STARTUP_DELAY_MS = 10_000;
/** 리스 연장 간격 — TTL(120초)보다 넉넉히 짧게(다른 러너와 같다). */
const LEASE_EXTEND_MS = 30_000;
/** 공장 현지 03:00 이상 06:00 미만(사용자 결정 2026-12-12 「현장 새벽 3시」). */
const WINDOW_FROM = '03:00';
const WINDOW_UNTIL = '06:00';

/** 차례대로 부른다. 한 단계가 실패해도 다음 단계는 돈다. 칸 만들기는 짧고 지우기와 겹치지 않게 먼저 한다. */
const STEPS: readonly (readonly [string, (prisma: PrismaService, batchSize: number, proceed: Proceed) => Promise<StepOutcome>])[] = [
  ['ensureMonthPartitions', ensureMonthPartitions],
  ['purgeExpiredIdempotency', purgeExpiredIdempotency],
  ['purgeNotifications', purgeNotifications],
  ['purgeInboundMessages', purgeInboundMessages],
  ['purgeClientEvents', purgeClientEvents],
  ['recordTableSizes', recordTableSizes],
];

export interface StepReport extends StepOutcome {
  step: string;
  ms: number;
}

/**
 * 새벽 유지 작업(성능 #1395 2단계) — 월별 칸을 미리 만들고, 공장 구분이 없는 쌓이는 표를 하루 한 번 정리한다.
 * 한 공장이라도 현지 시각이 창 안이고 그 공장 현지 날짜에 아직 돌지 않았으면 돈다. 다 돌면 모든 공장에 그 순간의 현지 날짜를
 * 적는다 — 시간대가 겹치는 공장들은 하루 한 번으로 모이고, 멀리 떨어진 공장이 있으면 그쪽 새벽에 한 번 더 돈다(지울 것이 없으면 끝).
 * 기억은 인스턴스 메모리라 다시 띄우면 그날 창 안에서 한 번 더 돈다 — 해가 없다. 멈추거나 리스를 잃으면 적지 않아 다음 회차에 잇는다.
 * 시각은 `tick(now)` 로만 받는다 — 검사가 시각을 움직인다. 지우는 경계는 DB 의 `now()` 다.
 */
export class NightlyMaintenanceRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NightlyMaintenanceRunner.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  private leaseExtendedAt = 0;
  /** 공장 id → 마지막으로 다 돈 때의 그 공장 현지 날짜(YYYY-MM-DD). */
  private readonly lastRunDate = new Map<string, string>();

  constructor(
    private readonly enabled: boolean,
    private readonly prisma: PrismaService,
    private readonly lease: Pick<SyncLease, 'acquire' | 'release'>,
    private readonly batchSize = PURGE_BATCH_SIZE,
  ) {}

  onApplicationBootstrap(): void {
    if (this.enabled) this.schedule(STARTUP_DELAY_MS);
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
        .catch((error: unknown) => this.logger.warn(`새벽 유지 회차 실패 — ${messageOf(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule(NIGHTLY_MAINTENANCE_TICK_MS);
        });
    }, delayMs);
  }

  /**
   * 한 회차 — 돌지 않았으면 null, 돌았으면 단계마다 결과. 검사는 이것을 직접 부른다
   * (`plantIds` 로 공장을 좁힌다 — 같은 DB 에 다른 검사가 남긴 공장의 시간대에 흔들리지 않게).
   */
  async tick(now: Date = new Date(), plantIds?: readonly bigint[]): Promise<StepReport[] | null> {
    const plants = await this.prisma.plant.findMany({
      where: { is_active: true, ...(plantIds === undefined ? {} : { plant_id: { in: [...plantIds] } }) },
      select: { plant_id: true, timezone_code: true },
    });
    const today = new Map(plants.map((plant) => [String(plant.plant_id), localDate(now, plant.timezone_code)]));
    const due = plants.some((plant) => {
      const clock = localClock(now, plant.timezone_code);
      const key = String(plant.plant_id);
      return clock >= WINDOW_FROM && clock < WINDOW_UNTIL && this.lastRunDate.get(key) !== today.get(key);
    });
    if (!due || !(await this.lease.acquire().catch(() => false))) return null;
    this.leaseExtendedAt = Date.now();

    let interrupted = false;
    const proceed: Proceed = async () => {
      if (this.stopping || !(await this.keepLease())) interrupted = true;
      return !interrupted;
    };
    const reports: StepReport[] = [];
    for (const [step, run] of STEPS) {
      if (!(await proceed())) break;
      const startedAt = Date.now();
      const outcome = await run(this.prisma, this.batchSize, proceed);
      const report = { step, ...outcome, ms: Date.now() - startedAt };
      reports.push(report);
      const detail = report.detail === undefined ? '' : ` · ${report.detail}`;
      const line = `새벽 유지 ${step} — ${String(report.count)}건${detail} · ${String(report.ms)}ms`;
      if (report.failure === undefined) this.logger.log(line);
      else this.logger.warn(`${line} · 멈춤: ${report.failure}`);
      for (const warning of report.warnings ?? []) this.logger.warn(`새벽 유지 ${step} — ${warning}`);
    }
    if (!interrupted) for (const [key, date] of today) this.lastRunDate.set(key, date);
    return reports;
  }

  private async keepLease(): Promise<boolean> {
    if (Date.now() - this.leaseExtendedAt < LEASE_EXTEND_MS) return true;
    if (!(await this.lease.acquire().catch(() => false))) return false;
    this.leaseExtendedAt = Date.now();
    return true;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
