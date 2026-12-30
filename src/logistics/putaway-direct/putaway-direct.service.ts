import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { ContractException, ErrorItem } from '../../common/errors';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { InventoryPostingService } from '../../core/inventory-posting';
import { NumberingService } from '../../core/numbering';
import { OutboxService } from '../../core/outbox';
import { PrismaService } from '../../prisma/prisma.service';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { PutawayDirectQueryService } from './putaway-direct.query.service';
import { PutawayDirectResult, PutawayLotsInput, PutawayLotsResult, PutawayTarget, placeOf, putawayLots, rejected } from './putaway-lots';

export interface PutawayDirectBody { locationId: number; confirmUndesignated?: boolean; businessDate: string; occurredAt: string }
export interface PutawayTemporaryBody { warehouseId: number; businessDate: string; occurredAt: string }

const NUMBER_RETRY = 3;
/** 코어가 「지정 품목만 받기」 위치에서 거절한 코드(S7) — PDA 가 같은 알림을 보이게 판정 코드로 바꾼다. */
const CORE_RESTRICTED = 'LOCATION_ITEM_RESTRICTED';
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

/** 적치 지시 없는 구매 입고 적치(피처 009 contracts §4·§5) — 규칙은 `putaway-lots.ts` 한 곳이다. */
@Injectable()
export class PutawayDirectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly numbering: NumberingService,
    private readonly outbox: OutboxService,
    private readonly idempotency: IdempotencyService,
    private readonly queries: PutawayDirectQueryService,
  ) {}

  putaway(request: Request, lotId: number, body: PutawayDirectBody, actor: LogisticsWriteActor, plantId: bigint | null): Promise<PutawayDirectResult> {
    const target: PutawayTarget = { kind: 'location', locationId: BigInt(body.locationId), confirmUndesignated: body.confirmUndesignated === true };
    return this.write(request, BigInt(lotId), body, target, actor, plantId);
  }

  putawayTemporary(request: Request, lotId: number, body: PutawayTemporaryBody, actor: LogisticsWriteActor, plantId: bigint | null): Promise<PutawayDirectResult> {
    return this.write(request, BigInt(lotId), body, { kind: 'warehouse', warehouseId: BigInt(body.warehouseId) }, actor, plantId);
  }

  private async write(
    request: Request, lotId: bigint, body: { businessDate: string; occurredAt: string }, target: PutawayTarget, actor: LogisticsWriteActor, plantId: bigint | null,
  ): Promise<PutawayDirectResult> {
    assertTimes(body);
    const context = idempotencyContextOf(request, HttpStatus.CREATED);
    const replay = await this.idempotency.replayExisting<PutawayDirectResult>(context);
    if (replay !== undefined) return replay.body;
    // 거절(400·409)을 채번 «전»에 낸다 — 같은 판정을 LOT 을 잠근 뒤 한 번 더 한다.
    const preview = await this.queries.pendingFacts(plantId, lotId);
    const mode = (await placeOf(this.prisma, target)).judge(preview);
    if (mode instanceof HttpException) throw mode;

    const input = { lotIds: [lotId], target, businessDate: body.businessDate, occurredAt: body.occurredAt, actor, plantId };
    return this.run(context, input, [{ lotId, plantId: preview.plantId }], ({ done, refused }) => {
      const refusal = refused.get(lotId);
      if (refusal !== undefined) throw refusal;
      return done.get(lotId) as PutawayDirectResult;
    });
  }

  /** 입고 번호를 트랜잭션 밖에서 공장마다 한 번에 뽑고 적치한다. `answer` 가 돌려준 값이 재전송이 받을 응답이다. */
  private async run<T>(
    context: IdempotencyContext, input: Omit<PutawayLotsInput, 'receiptNos'>, lots: readonly { lotId: bigint; plantId: bigint }[], answer: (result: PutawayLotsResult) => T,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const receiptNos = new Map<bigint, string>();
      for (const plantId of new Set(lots.map((lot) => lot.plantId))) {
        const own = lots.filter((lot) => lot.plantId === plantId);
        const numbers = await this.numbering.nextMany('GOODS_RECEIPT', plantId, input.businessDate, own.length);
        own.forEach((lot, index) => receiptNos.set(lot.lotId, numbers[index]));
      }
      try {
        const deps = { posting: this.posting, outbox: this.outbox, queries: this.queries };
        const outcome = await this.idempotency.run(context, async (tx) => answer(await putawayLots(tx, deps, { ...input, receiptNos })), TRANSACTION_OPTIONS);
        return outcome.body;
      } catch (error) {
        if (!isDuplicateNo(error) || attempt >= NUMBER_RETRY) throw restricted(error);
      }
    }
  }
}

/** 잠금 사이에 옵션이 켜져 코어가 거절하면(대기열 기록 포함) 판정과 같은 코드로 돌려준다(FR-017d). */
function restricted(error: unknown): unknown {
  if (!(error instanceof ContractException)) return error;
  const items = (error.getResponse() as { errors?: ErrorItem[] }).errors ?? [];
  return items.some((item) => item.code === CORE_RESTRICTED) ? rejected('RESTRICTED_LOCATION', 'locationId') : error;
}

function assertTimes(body: { businessDate: string; occurredAt: string }): void {
  const errors: ErrorItem[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.businessDate)) errors.push({ scope: 'field', field: 'businessDate', code: 'INVALID', message: 'YYYY-MM-DD 형식입니다.' });
  if (Number.isNaN(Date.parse(body.occurredAt))) errors.push({ scope: 'field', field: 'occurredAt', code: 'INVALID', message: '시각 형식이 아닙니다.' });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/** 번호가 겹쳤다 — 입고 전표는 SQL 로 넣어 P2010(23505), 원장은 Prisma 로 넣어 P2002 로 온다. */
function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = error.meta ?? {};
  if (error.code === 'P2010') return meta.code === '23505' && String(meta.message).includes('goods_receipt_no');
  return error.code === 'P2002' && Array.isArray(meta.target) && meta.target.some((column) => ['goods_receipt_no', 'transaction_no'].includes(String(column)));
}
