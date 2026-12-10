import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { MaterialIssueReleaser } from '../../core/material-issue/release-request';
import { recordRequestAudit } from '../../core/material-issue/request-lifecycle';
import { NumberingService } from '../../core/numbering';
import { SyncLease } from '../../integration/erp/sync-lease';
import { nextSiteMorning } from '../../integration/zalo/zalo-error-policy';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';

export const MATERIAL_ISSUE_RELEASE_LEASE = 'material-issue-release';
/** 60초 주기 — 공장 현지 00:00 뒤 5분 안에 배포한다(SC-001). 밀린 건은 다음 회차가 이어 받는다. */
export const TICK_MS = 60_000;
/** 부팅 직후 바로 돌지 않는다 — 헬스체크가 먼저 통과해야 블루-그린 전환이 된다(Zalo·ERP 러너와 같다). */
export const STARTUP_DELAY_MS = 10_000;
export const BATCH_SIZE = 20;
/** 배포에 실패한 요청은 이 간격 뒤에 다시 시도한다 — 회차마다 같은 실패로 채번·로그를 쌓지 않는다. */
export const RETRY_AFTER_MS = 10 * 60_000;
/** 리스 연장 간격 — TTL(120초)보다 넉넉히 짧게. 건마다 늘리면 밀린 묶음에서 쓰기가 건수만큼이다(Zalo 러너와 같다). */
export const LEASE_EXTEND_MS = 30_000;
const SITE_TIMEZONE = 'Asia/Ho_Chi_Minh';

class Stopping extends Error {}

/** 공장 한 곳을 배포한 결과 — 남이 쥐고 있어 건너뛴 요청은 어느 쪽에도 세지 않는다. */
export interface ReleaseTally {
  releasedCount: number;
  failedCount: number;
}

/** 누가 배포하는가 — 러너 회차(사람 없음 · 리스를 지킴 · 실패 건은 간격 뒤에)와 「지금 배포」(누른 사람). */
interface ReleaseBy {
  actorId: number | null;
  retryBefore: Date;
  beforeEach: () => Promise<void>;
}

/**
 * 00:00 자동 배포(피처 003 · research R-9) — 공장마다 현지 날짜를 구해, 출고 작업일이 그날 이하인 대기 요청을
 * 한 건씩 각자의 트랜잭션으로 배포한다(FR-019). 한 건 실패가 나머지를 막지 않고, 실패는 별도 트랜잭션으로
 * `release_attempted_at`·`release_error_text` 에 남긴다(FR-022).
 *
 * 「한 대만」은 리스가, 「한 번만」은 행 잠금·대기 가드가 지킨다(FR-020) — 건마다 트랜잭션에서
 * `FOR UPDATE SKIP LOCKED` 로 그 한 건을 집고, 남이 쥐고 있으면(다른 러너·수정·취소) 건너뛰어 다음 회차에 다시 본다.
 * 시각은 `tick(now)` 로만 받는다 — 검사가 시각을 움직인다.
 *
 * 공장마다 켜고 끈다(사용자 결정 2026-12-10) — 켠 공장만, 시작일(공장 현지)부터 돈다. 환경값 `MATERIAL_ISSUE_RELEASE_ENABLED` 는
 * 서버 전체 비상 스위치다.
 */
export class MaterialIssueReleaseRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MaterialIssueReleaseRunner.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  private leaseExtendedAt = 0;

  constructor(
    private readonly enabled: boolean,
    private readonly prisma: PrismaService,
    private readonly lease: Pick<SyncLease, 'acquire' | 'release'>,
    private readonly releaser: Pick<MaterialIssueReleaser, 'release'>,
    private readonly numbering: Pick<NumberingService, 'next'>,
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
        .catch((error: unknown) => this.logger.warn(`출고 요청 배포 회차 실패 — ${messageOf(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule(TICK_MS);
        });
    }, delayMs);
  }

  /** 한 회차. 배포한 요청 수를 낸다. 검사는 이것을 직접 부른다. */
  async tick(now: Date = new Date()): Promise<number> {
    if (!(await this.lease.acquire().catch(() => false))) return 0;
    this.leaseExtendedAt = Date.now();
    const [plants, settings] = await Promise.all([
      this.prisma.plant.findMany({ where: { is_active: true }, select: { plant_id: true, timezone_code: true } }),
      this.prisma.material_issue_release_setting.findMany({ where: { auto_enabled: true }, select: { plant_id: true, auto_from: true } }),
    ]);
    // 켠 행은 시작일이 늘 있다(표 CHECK).
    const startsOn = new Map(settings.map((row) => [row.plant_id, (row.auto_from as Date).toISOString().slice(0, 10)]));
    const by: ReleaseBy = { actorId: null, retryBefore: new Date(now.getTime() - RETRY_AFTER_MS), beforeEach: () => this.keepRunning() };
    let released = 0;
    try {
      for (const plant of plants) {
        const today = localDate(now, plant.timezone_code);
        const from = startsOn.get(plant.plant_id);
        if (from === undefined || from > today) continue;
        released += (await this.releasePlant(plant.plant_id, today, now, by)).releasedCount;
      }
    } catch (error) {
      if (!(error instanceof Stopping)) throw error;
    }
    return released;
  }

  /**
   * 「지금 배포」(관리웹 · 켜면서 밀린 요청을 바로) — 환경값·리스와 상관없다. 「한 번만」은 건마다의 행 잠금이 지키므로 러너와 겹쳐도 된다.
   * 사람이 누른 것이라 최근에 실패한 건도 다시 해 본다.
   */
  releaseNow(plantId: bigint, today: string, now: Date, actorId: number): Promise<ReleaseTally> {
    return this.releasePlant(plantId, today, now, { actorId, retryBefore: now, beforeEach: async () => undefined });
  }

  private async releasePlant(plantId: bigint, today: string, now: Date, by: ReleaseBy): Promise<ReleaseTally> {
    const tally: ReleaseTally = { releasedCount: 0, failedCount: 0 };
    // 이 회차에 이미 손댄 요청은 다시 고르지 않는다 — 실패 기록마저 실패해도 다음 묶음으로 넘어간다.
    const tried: bigint[] = [];
    for (;;) {
      const due = await this.due(plantId, today, by.retryBefore, tried);
      if (due.length === 0) return tally;
      for (const requestId of due) {
        await by.beforeEach();
        tried.push(requestId);
        const outcome = await this.releaseOne(plantId, requestId, today, now, by.actorId);
        if (outcome === 'RELEASED') tally.releasedCount += 1;
        if (outcome === 'FAILED') tally.failedCount += 1;
      }
    }
  }

  /** 러너 회차만 — 종료 중이면 접고, 30초마다 리스를 늘린다(남이 가져갔으면 이 회차를 접는다). */
  private async keepRunning(): Promise<void> {
    if (this.stopping) throw new Stopping();
    if (Date.now() - this.leaseExtendedAt < LEASE_EXTEND_MS) return;
    if (!(await this.lease.acquire().catch(() => false))) throw new Stopping();
    this.leaseExtendedAt = Date.now();
  }

  /**
   * 출고 작업일이 공장 오늘 이하인 대기 요청. 공장은 출발 창고의 공장이다. `retryBefore` 뒤에 실패한 건은 고르지 않는다.
   * 같은 출고 작업일 안에서는 W/O 계획 시작 순이다 — 앞 W/O 봉지가 먼저 배정돼야 뒤 W/O 의 이관 예정을 잡는다(C안).
   * ⛔ 시간대 캐스팅이 없다 — 공장 오늘은 앱이 `timezone_code` 로 풀어 날짜 문자열로 넘긴다.
   */
  private async due(plantId: bigint, today: string, retryBefore: Date, tried: bigint[]): Promise<bigint[]> {
    const rows = await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT r.material_issue_request_id AS id
        FROM logistics.material_issue_request r
        JOIN mdm.warehouse w ON w.warehouse_id = r.source_warehouse_id
        LEFT JOIN production.work_order wo ON wo.work_order_id = r.work_order_id
       WHERE r.status_code = 'WAITING'
         AND w.plant_id = ${plantId}
         AND r.issue_work_date <= ${today}::date
         AND (r.release_error_text IS NULL OR r.release_attempted_at IS NULL OR r.release_attempted_at < ${retryBefore})
         AND NOT (r.material_issue_request_id = ANY(${tried}::bigint[]))
       ORDER BY r.issue_work_date, wo.planned_start_at NULLS LAST, r.material_issue_request_id
       LIMIT ${BATCH_SIZE}`;
    return rows.map((row) => row.id);
  }

  private async releaseOne(plantId: bigint, requestId: bigint, today: string, now: Date, actorId: number | null): Promise<'RELEASED' | 'SKIPPED' | 'FAILED'> {
    try {
      // 채번은 트랜잭션 밖이다 — 쓰지 않으면(이미 배포됨·재고 없음) 결번이다.
      const pickingOrderNo = await this.numbering.next('PICKING_ORDER', plantId, today);
      const zaloNotBefore = holdZaloUntil(now);
      const released = await this.prisma.$transaction(async (tx) => {
        // 남이 쥔 요청(수정·취소 중)은 기다리지 않고 건너뛴다 — 다음 회차가 다시 고른다.
        const [free] = await tx.$queryRaw<{ id: bigint }[]>`
          SELECT material_issue_request_id AS id FROM logistics.material_issue_request
           WHERE material_issue_request_id = ${requestId} AND status_code = 'WAITING'
             FOR UPDATE SKIP LOCKED`;
        if (free === undefined) return false;
        return this.releaser.release(tx, requestId, pickingOrderNo, actorId, {
          now,
          ...(zaloNotBefore === undefined ? {} : { zaloNotBefore }),
        });
      });
      return released ? 'RELEASED' : 'SKIPPED';
    } catch (error) {
      const message = messageOf(error).slice(0, 1000);
      this.logger.warn(`출고 요청 배포 실패 — ${requestId}: ${message}`);
      await this.prisma
        .$transaction(async (tx) => {
          const { count } = await tx.material_issue_request.updateMany({
            where: { material_issue_request_id: requestId, status_code: 'WAITING' },
            data: { release_attempted_at: now, release_error_text: message },
          });
          if (count > 0) await recordRequestAudit(tx, { requestId, action: 'RELEASE_FAILED', actorId, detail: { errorText: message }, at: now });
        })
        .catch((recordError: unknown) => this.logger.warn(`배포 실패 기록 실패 — ${messageOf(recordError)}`));
      return 'FAILED';
    }
  }
}

/**
 * 현장 07:00 전에 배포했으면 그날 07:00 까지 Zalo 를 미룬다(FR-021a). 07:00 이후면 바로 — `undefined`.
 * ⚠ `nextSiteMorning` 은 고정 UTC+7 이다(research R-18 — 지금 공장은 모두 UTC+7).
 */
export function holdZaloUntil(now: Date): Date | undefined {
  const morning = nextSiteMorning(now);
  return localDate(morning, SITE_TIMEZONE) === localDate(now, SITE_TIMEZONE) ? morning : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
