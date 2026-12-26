import { HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

import { arrivalLocationId } from '../../core/material-issue/production-warehouse';
import { ReplenishmentCreator, sourceGroups } from '../../core/material-issue/replenishment-create';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { holdZaloUntil } from '../material-issue-request/material-issue-release.runner';
import { LineMeta, decideItems } from './replenishment-decide';
import { plantMaterialWarehouses } from '../../core/material-issue/replenishment-source';
import { createdResult } from './replenishment-plan';

/** 실행 방식 — 정해진 시각(러너) 또는 지금 실행(관리웹 · 실행한 계정). */
export type RunTrigger = { code: 'SCHEDULED' } | { code: 'MANUAL'; appUserId: number };
export const SCHEDULED_TRIGGER: RunTrigger = { code: 'SCHEDULED' };

/** 같은 창고가 돌고 있을 때 지금 실행이 물러나는 409 — 실패 기록을 남기지 않는다(돈 적이 없다). */
export class ReplenishmentRunning extends ContractException {
  constructor() {
    super(HttpStatus.CONFLICT, [
      { scope: 'screen', code: ERROR_CODE.REPLENISHMENT_RUNNING, message: '이 생산 창고의 자동 보충이 지금 돌고 있습니다. 끝난 뒤 다시 실행하세요.' },
    ]);
  }
}

/**
 * 생산 창고 하나의 자동 보충 실행(피처 004 · US5) — 관리 품목을 판단해 출고 자재 창고별 「자동」 요청을 만들고 실행 기록·결과 줄을
 * 한 트랜잭션으로 남긴다. 실패는 별도 트랜잭션으로 `FAILED` 를 남긴다. 러너(정해진 시각)와 관리웹 지금 실행이 같이 쓴다.
 */
export class ReplenishmentExecution {
  private readonly logger = new Logger(ReplenishmentExecution.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly creator: Pick<ReplenishmentCreator, 'write'>,
    private readonly numbering: Pick<NumberingService, 'nextMany'>,
  ) {}

  /**
   * 창고 하나. 남긴 실행 기록 id(실패 기록 포함). 다른 러너가 먼저 돌았거나 실패 기록마저 못 남겼으면 `undefined`.
   * 지금 실행이 같은 창고의 실행과 겹치면 409 를 던진다.
   */
  async run(plantId: bigint, warehouseId: bigint, today: string, now: Date, trigger: RunTrigger = SCHEDULED_TRIGGER): Promise<bigint | undefined> {
    try {
      const items = await this.prisma.replenishment_item.findMany({
        where: { warehouse_id: warehouseId },
        select: { source_warehouse_id: true },
      });
      // ⛔ 번호는 트랜잭션 «밖»에서 — 출고 자재 창고 수만큼(상한: 관리 품목의 창고 + 공장의 자재창고). 쓰지 않으면 결번이다.
      const reserved = sortedUnique([...items.map((i) => i.source_warehouse_id), ...(await plantMaterialWarehouses(this.prisma, plantId))]);
      const count = reserved.length;
      const [requestNos, pickingNos] =
        count === 0
          ? [[], []]
          : await Promise.all([
              this.numbering.nextMany('MATERIAL_ISSUE_REQUEST', plantId, today, count),
              this.numbering.nextMany('PICKING_ORDER', plantId, today, count),
            ]);
      return await this.prisma.$transaction((tx) => this.write(tx, warehouseId, today, now, { reserved, requestNos, pickingNos }, trigger));
    } catch (error) {
      if (error instanceof ReplenishmentRunning) throw error;
      // 같은 (창고, 날짜) 정해진 시각 기록이 이미 있다 — 다른 러너가 먼저 돌았다. 건너뛴다.
      if (isUniqueViolation(error)) return undefined;
      const message = messageOf(error).slice(0, 1000);
      this.logger.warn(`자동 보충 실패 — 창고 ${warehouseId}: ${message}`);
      const [failed] = await this.prisma.replenishment_run
        .createManyAndReturn({
          data: [{
            warehouse_id: warehouseId, run_date: dateOf(today), started_at: now, finished_at: now, status_code: 'FAILED', error_text: message,
            ...triggerColumns(trigger),
          }],
          skipDuplicates: true,
          select: { replenishment_run_id: true },
        })
        .catch((recordError: unknown) => {
          this.logger.warn(`자동 보충 실패 기록 실패 — ${messageOf(recordError)}`);
          return [];
        });
      return failed?.replenishment_run_id;
    }
  }

  private async write(
    tx: Prisma.TransactionClient,
    warehouseId: bigint,
    today: string,
    now: Date,
    numbers: Reserved,
    trigger: RunTrigger,
  ): Promise<bigint> {
    await lockWarehouse(tx, warehouseId, trigger);
    // 기록을 먼저 넣는다 — 두 번째 러너는 여기서 UNIQUE(SCHEDULED 만)에 걸려 트랜잭션째 물러난다.
    const run = await tx.replenishment_run.create({
      data: { warehouse_id: warehouseId, run_date: dateOf(today), started_at: now, status_code: 'DONE', ...triggerColumns(trigger) },
      select: { replenishment_run_id: true },
    });
    const { checkedCount, lines, requested } = await decideItems(tx, warehouseId, today);
    let createdCount = 0;
    if (requested.length > 0) {
      const zaloNotBefore = holdZaloUntil(now);
      const created = await this.creator.write(
        tx,
        {
          productionWarehouseId: warehouseId,
          destinationLocationId: await arrivalLocationId(tx, warehouseId),
          issueWorkDate: today,
          origin: 'AUTO',
          runId: run.replenishment_run_id,
          lines: requested,
          actorId: null,
          now,
          ...(zaloNotBefore === undefined ? {} : { zaloNotBefore }),
        },
        alignNumbers(numbers, sourceGroups(requested)),
      );
      createdCount = created.requests.length;
      const metaOf = new Map<bigint, LineMeta>(requested.map((r) => [r.itemId, { usable: r.usable, basis: r.basis, demand: r.demand }]));
      for (const request of created.requests) {
        for (const row of request.lines) {
          lines.push({
            itemId: row.line.itemId,
            resultCode: createdResult(row.requested, row.shortage),
            ...(metaOf.get(row.line.itemId) as LineMeta),
            requestedQty: row.requested,
            shortageQty: row.shortage,
            requestId: request.requestId,
          });
        }
      }
      for (const row of created.skippedLines) {
        lines.push({
          itemId: row.line.itemId, resultCode: 'NO_SOURCE_STOCK', ...(metaOf.get(row.line.itemId) as LineMeta),
          requestedQty: new Prisma.Decimal(0), shortageQty: row.line.requestedQty, requestId: null,
        });
      }
    }
    if (lines.length > 0) {
      await tx.replenishment_run_line.createMany({
        data: lines.map((l) => ({
          replenishment_run_id: run.replenishment_run_id,
          item_id: l.itemId,
          result_code: l.resultCode,
          usable_qty: l.usable,
          basis_code: l.basis,
          demand_qty: l.demand,
          requested_qty: l.requestedQty,
          shortage_qty: l.shortageQty,
          material_issue_request_id: l.requestId,
        })),
      });
    }
    await tx.replenishment_run.update({
      where: { replenishment_run_id: run.replenishment_run_id },
      data: { finished_at: now, checked_item_count: checkedCount, created_request_count: createdCount },
    });
    return run.replenishment_run_id;
  }
}

function triggerColumns(trigger: RunTrigger) {
  return trigger.code === 'MANUAL' ? { trigger_code: 'MANUAL', triggered_by: BigInt(trigger.appUserId) } : { trigger_code: 'SCHEDULED' };
}

/**
 * 같은 창고의 실행을 한 줄로 세운다 — 러너는 앞 실행이 끝나길 기다리고, 지금 실행은 이미 돌고 있으면 409 로 물러난다.
 * (출고 자재 창고, 품목) 쌍 잠금(`lockPairs`)보다 «먼저» 잡아 잠금 순서가 늘 같다.
 */
async function lockWarehouse(tx: Prisma.TransactionClient, warehouseId: bigint, trigger: RunTrigger): Promise<void> {
  const key = `replenishment-run:${warehouseId}`;
  if (trigger.code === 'SCHEDULED') {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
    return;
  }
  const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
  if (!row.locked) throw new ReplenishmentRunning();
}


/** 트랜잭션 밖에서 받은 번호 — 그때 출고 자재 창고 후보(정렬)마다 한 쌍. */
interface Reserved {
  reserved: bigint[];
  requestNos: string[];
  pickingNos: string[];
}

function sortedUnique(ids: bigint[]): bigint[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * 번호는 채번 때의 출고 자재 창고 목록 기준이다 — 실제 요청 묶음(`sourceGroups`)의 순서에 맞춰 고른다.
 * 생성 함수는 묶음 순서의 index 로 번호를 쓴다.
 */
function alignNumbers(numbers: Reserved, groups: bigint[]): { requestNos: string[]; pickingNos: string[] } {
  const index = groups.map((g) => numbers.reserved.indexOf(g));
  // 채번 뒤 관리 품목이 바뀌어 새 출고 자재 창고가 생겼다 — 번호 없이 만들지 않는다(그 창고는 실패로 남고 다음 날 돈다).
  if (index.includes(-1)) throw new Error('채번 뒤 관리 품목의 출고 자재 창고가 바뀌었다');
  return { requestNos: index.map((i) => numbers.requestNos[i]), pickingNos: index.map((i) => numbers.pickingNos[i]) };
}

export function dateOf(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** 실행 기록 UNIQUE(창고, 날짜) 위반만 — 다른 유일 위반(번호 등)은 실패로 남긴다. */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta as { target?: unknown } | undefined)?.target;
  const columns = Array.isArray(target) ? target.map(String) : typeof target === 'string' ? [target] : [];
  return columns.includes('run_date') || columns.some((c) => c.includes('uq_replenishment_run_warehouse_date'));
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
