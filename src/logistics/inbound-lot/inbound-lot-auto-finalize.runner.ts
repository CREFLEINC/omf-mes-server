import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { SyncLease } from '../../integration/erp/sync-lease';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InboundLotAutoFinalizeAttempt, attemptOfError, finishedAtOf, inboundLotAutoFinalizeSetting, inboundLotDueOn, messageOf,
} from './inbound-lot-auto-finalize';
import { InboundLotFinalizeService } from './inbound-lot-finalize.service';
import { finalizableIds } from './inbound-lot-finalizable';

export const INBOUND_LOT_AUTO_FINALIZE_LEASE = 'inbound-lot-auto-finalize';
/** 60초 주기 — 공장 현지 날짜가 바뀐 뒤 처음 회차에만 그 공장을 돈다(서버가 내려가 있었어도 따라잡는다). */
const TICK_MS = 60_000;
/** 부팅 직후 바로 돌지 않는다 — 헬스체크가 먼저 통과해야 블루-그린 전환이 된다. */
const STARTUP_DELAY_MS = 10_000;
/** 리스 연장 간격 — TTL(120초)보다 넉넉히 짧게(W/O 자동 최종 마감 러너와 같다). */
const LEASE_EXTEND_MS = 30_000;
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

/**
 * 입하 LOT 자동 최종 마감 러너(사용자 결정 2026-12-29 · client#3172) — 마감 승인 대기가 된 다음 날 시스템이 최종 마감하고 ERP
 * 구매입고를 적재한다. 관리웹 「최종 마감」과 같은 코어(`finalizeLocked`)다. 공장 정책을 켠 공장만, 하루 한 번 돈다.
 * 도는 방식(공장마다 하루 한 번 · 리스 · 건마다 트랜잭션 · 시도 기록)은 `work-order-auto-finalize.runner.ts` 와 같다.
 * 시각은 `tick(now)` 로만 받는다 — 검사가 시각을 움직인다.
 */
export class InboundLotAutoFinalizeRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(InboundLotAutoFinalizeRunner.name);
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
    private readonly finalizer: Pick<InboundLotFinalizeService, 'askCustoms' | 'finalizeBySystem'>,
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
        .catch((error: unknown) => this.logger.warn(`입하 LOT 자동 최종 마감 회차 실패 — ${messageOf(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule(TICK_MS);
        });
    }, delayMs);
  }

  /** 한 회차 — 최종 마감한 입하 LOT 수를 낸다. 검사는 이것을 직접 부른다(`plantIds` 로 공장을 좁힌다 — 같은 DB 의 다른 검사 입하 LOT 을 건드리지 않게). */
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
      let plantFinalized = 0;
      for (const id of await this.dueIds(plant.plant_id, plant.timezone_code, today)) {
        if (this.stopping || !(await this.keepLease())) return finalized + plantFinalized;
        if (await this.finalizeOne(id, now)) plantFinalized += 1;
      }
      this.lastRunDate.set(plantKey, today);
      if (plantFinalized > 0) this.logger.log(`입하 LOT 자동 최종 마감 — 공장 ${plantKey}: ${String(plantFinalized)}건`);
      finalized += plantFinalized;
    }
    return finalized;
  }

  /** 오늘 처리할 입하 LOT — 마감 승인 대기이고 처리 날짜가 됐다. */
  private async dueIds(plantId: bigint, timezone: string, today: string): Promise<bigint[]> {
    const setting = await inboundLotAutoFinalizeSetting(this.prisma, plantId, today);
    if (setting === null) return [];
    const ids = await finalizableIds(this.prisma, { plant_id: plantId });
    const finishedAt = await finishedAtOf(this.prisma, ids);
    return ids.filter((id) => {
      const dueOn = inboundLotDueOn(finishedAt.get(id) as Date, timezone, setting);
      return dueOn !== null && dueOn <= today;
    });
  }

  private async keepLease(): Promise<boolean> {
    if (Date.now() - this.leaseExtendedAt < LEASE_EXTEND_MS) return true;
    if (!(await this.lease.acquire().catch(() => false))) return false;
    this.leaseExtendedAt = Date.now();
    return true;
  }

  /** 한 건 — 최종 마감했으면 참. 막혔거나 잡혀 있거나 오류면 거짓(다음 날 다시)이고 시도를 남긴다. */
  private async finalizeOne(inboundLotId: bigint, now: Date): Promise<boolean> {
    try {
      // ERP 에 묻는 일은 트랜잭션 «밖»이다 — 화면의 최종 마감과 같다.
      const customs = await this.finalizer.askCustoms(Number(inboundLotId));
      if (await this.prisma.$transaction((tx) => this.finalizer.finalizeBySystem(tx, inboundLotId, customs), TRANSACTION_OPTIONS)) return true;
      await this.recordAttempt(inboundLotId, now, { resultCode: 'LOCKED', reasonCodes: [], errorMessage: null });
    } catch (error) {
      this.logger.warn(`입하 LOT 자동 최종 마감 건너뜀 — ${String(inboundLotId)}: ${messageOf(error).slice(0, 500)}`);
      await this.recordAttempt(inboundLotId, now, attemptOfError(error));
    }
    return false;
  }

  /** 마지막 시도를 덮어쓴다 — 기록이 실패해도 회차는 이어 간다(트랜잭션이 되돌려진 «뒤»라 따로 쓴다). */
  private async recordAttempt(inboundLotId: bigint, at: Date, attempt: InboundLotAutoFinalizeAttempt): Promise<void> {
    const data = { attempted_at: at, result_code: attempt.resultCode, reason_codes: attempt.reasonCodes, error_message: attempt.errorMessage };
    await this.prisma.inbound_lot_auto_finalize_attempt.upsert({ where: { inbound_lot_id: inboundLotId }, create: { inbound_lot_id: inboundLotId, ...data }, update: data })
      .catch((error: unknown) => this.logger.warn(`입하 LOT 자동 최종 마감 시도 기록 실패 — ${String(inboundLotId)}: ${messageOf(error)}`));
  }
}
