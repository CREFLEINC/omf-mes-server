import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { SettledPlan } from '../../core/material-issue/carryover-settle';
import { SyncLease } from '../../integration/erp/sync-lease';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { AutoFinalizeAttempt, attemptOfError } from './auto-finalize-attempt';
import { autoFinalizeDays, autoFinalizeDue } from './auto-finalize-date';
import { unsettledCancelled } from './cancelled-settlement';
import { WorkOrderFinalizeService } from './work-order-finalize.service';

export const WORK_ORDER_AUTO_FINALIZE_LEASE = 'work-order-auto-finalize';
/** 60초 주기 — 공장 현지 날짜가 바뀐 뒤 처음 회차에만 그 공장을 돈다(서버가 내려가 있었어도 따라잡는다). */
export const WORK_ORDER_AUTO_FINALIZE_TICK_MS = 60_000;
/** 부팅 직후 바로 돌지 않는다 — 헬스체크가 먼저 통과해야 블루-그린 전환이 된다. */
const STARTUP_DELAY_MS = 10_000;
/** 리스 연장 간격 — TTL(120초)보다 넉넉히 짧게(입하 LOT 자동 마감 러너와 같다). */
const LEASE_EXTEND_MS = 30_000;
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

/**
 * 자동 최종 마감 러너(피처 017 FR-022·023 · R-9) — 회차마다 공장 현지 오늘을 구해, 공장 정책 일수(기본 1 = 다음 날, 0 = 끔)가 된 POP 마감
 * W/O 를 건마다 한 트랜잭션으로 시스템이 최종 마감한다(방식 AUTO · 한 사람 없음). 관리웹 최종 마감과 같은 코어(`finalizeWithin`)다.
 * 공장마다 하루 한 번이다(T038 · FR-023) — 마지막으로 다 돈 현지 날짜를 기억해 날짜가 바뀐 공장만 돈다. 열린 세션이
 * 있어 건너뛴 W/O 는 다음 날 다시 본다(매 분 다시 시도하지 않는다). 기억은 인스턴스 메모리라 서버를 다시 띄우면 첫 회차에 그날 한 번
 * 더 돈다. 여러 인스턴스는 SyncLease 로 한 곳만 돈다. 공장을 다 돌기 전에 멈추거나 리스를 잃으면 그 공장은 기억하지 않아 다음 회차에
 * 다시 돈다. 다른 트랜잭션이 잡고 있으면 기다리지 않는다.
 * 자재 정산이 남은 취소 W/O 도 취소일부터 같은 일수로 본다(사용자 결정 2026-12-20).
 * 건너뛴 W/O 는 마지막 시도(시각·결과·이유)를 W/O 마다 한 줄 남긴다 — 관리웹이 왜 자동으로 안 됐는지 보인다(사용자 결정 2026-12-22).
 * 시각은 `tick(now)` 로만 받는다 — 검사가 시각을 움직인다(선례 `inbound-lot-auto-close.runner.ts`).
 */
export class WorkOrderAutoFinalizeRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkOrderAutoFinalizeRunner.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopping = false;
  private leaseExtendedAt = 0;
  /** 공장 id → 마지막으로 다 돈 공장 현지 날짜(YYYY-MM-DD). */
  private readonly lastRunDate = new Map<string, string>();

  constructor(
    private readonly enabled: boolean,
    private readonly prisma: PrismaService,
    private readonly lease: Pick<SyncLease, 'acquire' | 'release'>,
    private readonly finalizer: Pick<WorkOrderFinalizeService, 'finalizeWithin' | 'repickReceivers'>,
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
        .catch((error: unknown) => this.logger.warn(`자동 최종 마감 회차 실패 — ${messageOf(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule(WORK_ORDER_AUTO_FINALIZE_TICK_MS);
        });
    }, delayMs);
  }

  /** 한 회차 — 최종 마감한 W/O 수를 낸다. 검사는 이것을 직접 부른다(`plantIds` 로 공장을 좁힐 수 있다 — 같은 DB 의 다른 검사 W/O 를 건드리지 않게). */
  async tick(now: Date = new Date(), plantIds?: readonly bigint[]): Promise<number> {
    if (!(await this.lease.acquire().catch(() => false))) return 0;
    this.leaseExtendedAt = Date.now();
    const plants = await this.prisma.plant.findMany({
      where: plantIds === undefined ? {} : { plant_id: { in: [...plantIds] } },
      select: { plant_id: true, timezone_code: true }, orderBy: { plant_id: 'asc' },
    });
    let finalized = 0;
    for (const plant of plants) {
      if (this.stopping) break;
      const today = localDate(now, plant.timezone_code);
      const plantKey = String(plant.plant_id);
      if (this.lastRunDate.get(plantKey) === today) continue;
      const days = await autoFinalizeDays(this.prisma, plant.plant_id, today);
      if (days <= 0) {
        this.lastRunDate.set(plantKey, today);
        continue;
      }
      const closed = await this.prisma.work_order.findMany({
        where: {
          work_order_final_close: { is: null },
          AND: { OR: [{ closed_at: { not: null } }, { work_order_id: { in: await unsettledCancelled(this.prisma) } }] },
          OR: [{ production_line: { plant_id: plant.plant_id } }, { production_line_id: null, production_plan: { production_order: { plant_id: plant.plant_id } } }],
        },
        select: { work_order_id: true, closed_at: true, updated_at: true },
        orderBy: { work_order_id: 'asc' },
      });
      // 취소 시각 칸이 없어 `updated_at` 을 쓴다 — 취소 뒤 행이 바뀌면 그만큼 늦어질 뿐이다.
      const due = closed.filter((row) => autoFinalizeDue(row.closed_at ?? row.updated_at, plant.timezone_code, days, today));
      let plantFinalized = 0;
      for (const row of due) {
        if (this.stopping || !(await this.keepLease())) return finalized + plantFinalized;
        if (await this.finalizeOne(row.work_order_id, now)) plantFinalized += 1;
      }
      this.lastRunDate.set(plantKey, today);
      if (plantFinalized > 0) this.logger.log(`자동 최종 마감 — 공장 ${String(plant.plant_id)}: ${String(plantFinalized)}건`);
      finalized += plantFinalized;
    }
    return finalized;
  }

  private async keepLease(): Promise<boolean> {
    if (Date.now() - this.leaseExtendedAt < LEASE_EXTEND_MS) return true;
    if (!(await this.lease.acquire().catch(() => false))) return false;
    this.leaseExtendedAt = Date.now();
    return true;
  }

  /** 한 건 — 최종 마감했으면 참. 잡혀 있거나(SKIP LOCKED)·막혔거나·오류면 거짓(다음 날 다시)이고 시도를 남긴다. */
  private async finalizeOne(workOrderId: bigint, now: Date): Promise<boolean> {
    let settled: SettledPlan[] | null;
    try {
      settled = await this.prisma.$transaction(async (tx) => {
        if (!(await lockFree(tx, workOrderId))) return null;
        return (await this.finalizer.finalizeWithin(tx, workOrderId, 'AUTO')).settled;
      }, TRANSACTION_OPTIONS);
    } catch (error) {
      this.logger.warn(`자동 최종 마감 건너뜀 — W/O ${String(workOrderId)}: ${messageOf(error).slice(0, 500)}`);
      await this.recordAttempt(workOrderId, now, attemptOfError(error));
      return false;
    }
    if (settled === null) {
      await this.recordAttempt(workOrderId, now, { resultCode: 'LOCKED', reasonCodes: [], errorMessage: null });
      return false;
    }
    // 피킹 다시 내기는 최종 마감 커밋 «뒤» 일이다 — 실패해도 최종 마감은 된 것이다.
    await this.finalizer.repickReceivers(settled)
      .catch((error: unknown) => this.logger.warn(`최종 마감 뒤 피킹 다시 내기 실패 — W/O ${String(workOrderId)}: ${messageOf(error)}`));
    return true;
  }

  /** 마지막 시도를 덮어쓴다 — 기록이 실패해도 회차는 이어 간다(트랜잭션이 되돌려진 «뒤»라 따로 쓴다). */
  private async recordAttempt(workOrderId: bigint, at: Date, attempt: AutoFinalizeAttempt): Promise<void> {
    const data = { attempted_at: at, result_code: attempt.resultCode, reason_codes: attempt.reasonCodes, error_message: attempt.errorMessage };
    await this.prisma.work_order_auto_finalize_attempt.upsert({ where: { work_order_id: workOrderId }, create: { work_order_id: workOrderId, ...data }, update: data })
      .catch((error: unknown) => this.logger.warn(`자동 최종 마감 시도 기록 실패 — W/O ${String(workOrderId)}: ${messageOf(error)}`));
  }
}

/** 마감됐거나 취소됐고 최종 마감 전인 W/O 를 잠근다 — 다른 트랜잭션이 잡고 있으면 건너뛴다(SKIP LOCKED). */
async function lockFree(tx: Prisma.TransactionClient, workOrderId: bigint): Promise<boolean> {
  const rows = await tx.$queryRaw<{ work_order_id: bigint }[]>`
    SELECT w.work_order_id FROM production.work_order w
     WHERE w.work_order_id = ${workOrderId} AND (w.closed_at IS NOT NULL OR w.status_code = 'CANCELLED')
       AND NOT EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = w.work_order_id)
       FOR UPDATE SKIP LOCKED`;
  return rows.length === 1;
}

/** 소모 대조 막힘(피처 020 FR-016)은 사유 코드를 앞에 붙인다 — 다음 실행 때 다시 대조한다. */
function messageOf(error: unknown): string {
  if (error instanceof ConflictException && error.conflict.code === 'FINAL_CLOSE_BLOCKED') {
    const reasons = ((error.conflict.meta?.reasons ?? []) as { code: string }[]).map((reason) => reason.code).join('·');
    return `소모 대조 막힘(${reasons}) ${error.conflict.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
