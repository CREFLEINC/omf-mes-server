import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request } from 'express';

import { ConflictException, ContractException, ERROR_CODE, ErrorItem, MessageLocale, messageLocale, translateMessage } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { NumberingService } from '../../core/numbering';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { assertInstant } from '../../trace/lot/lot-rules';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { CloseInboundLotTarget, CloseInboundLotsResult, InboundLotCloseService, TRANSACTION_OPTIONS } from './inbound-lot-close';

/** 계약 `InboundLotBulkCloseReceipt`. */
export interface InboundLotBulkCloseReceipt {
  occurredAt: string;
  inboundLots: { inboundLotId: number; versionNo: number }[];
}

/** 계약 `InboundLotBulkCloseItem`. */
export type InboundLotBulkCloseItem =
  | { inboundLotId: number; closed: true; versionNo: number; iqcRequestId: number }
  | { inboundLotId: number; closed: false; error: { code: string; message: string } };

/** 계약 `InboundLotBulkClosed`. */
export interface InboundLotBulkClosedView {
  results: InboundLotBulkCloseItem[];
}

/** `POST /logistics/inbound-lots:close-receipt` — PDA 「전체 마감」. 마감할 수 없는 것만 까닭을 싣고 나머지는 한 번에 마감한다. */
@Injectable()
export class InboundLotCloseBulkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
    private readonly closer: InboundLotCloseService,
  ) {}

  async close(request: Request, body: InboundLotBulkCloseReceipt, actor: LogisticsWriteActor): Promise<InboundLotBulkClosedView> {
    assertBody(body);
    const context = idempotencyContextOf(request, HttpStatus.OK);
    const replay = await this.idempotency.replayExisting<InboundLotBulkClosedView>(context);
    if (replay !== undefined) return replay.body;

    const at = new Date(body.occurredAt);
    const lots = await this.targetsOf(body, at);
    const locale = messageLocale(request.headers['accept-language']);
    const outcome = await this.idempotency.run(context, async (tx) => {
      const result = await this.closer.closeInboundLots(tx, { actor, auto: false, at, terminalAudit: actor.terminalAudit, lots });
      return { results: lots.map((lot) => itemOf(lot.inboundLotId, result, locale)) };
    }, TRANSACTION_OPTIONS);
    return outcome.body;
  }

  /** IQC 요청 번호는 트랜잭션 밖에서 공장마다 한 번에 뽑는다. 없는 입하 LOT 은 번호 없이 넘겨 코어가 거절한다. */
  private async targetsOf(body: InboundLotBulkCloseReceipt, at: Date): Promise<CloseInboundLotTarget[]> {
    const heads = await this.prisma.inbound_lot.findMany({
      where: { inbound_lot_id: { in: body.inboundLots.map((row) => BigInt(row.inboundLotId)) } },
      select: { inbound_lot_id: true, plant_id: true, plant: { select: { timezone_code: true } } },
    });
    const numbered = new Map<bigint, Pick<CloseInboundLotTarget, 'effectiveDate' | 'iqcRequestNo'>>();
    for (const plantId of new Set(heads.map((head) => head.plant_id))) {
      const own = heads.filter((head) => head.plant_id === plantId);
      const effectiveDate = localDate(at, own[0].plant.timezone_code);
      const numbers = await this.numbering.nextMany('INSPECTION_REQUEST', plantId, effectiveDate, own.length);
      own.forEach((head, index) => numbered.set(head.inbound_lot_id, { effectiveDate, iqcRequestNo: numbers[index] }));
    }
    return body.inboundLots.map((row) => {
      const inboundLotId = BigInt(row.inboundLotId);
      return { inboundLotId, versionNo: row.versionNo, ...(numbered.get(inboundLotId) ?? { effectiveDate: '', iqcRequestNo: null }) };
    });
  }
}

function assertBody(body: InboundLotBulkCloseReceipt): void {
  const errors: ErrorItem[] = [];
  assertInstant('occurredAt', body.occurredAt, errors);
  const seen = new Set<number>();
  body.inboundLots.forEach(({ inboundLotId }, index) => {
    if (seen.has(inboundLotId)) {
      errors.push({ scope: 'field', field: `inboundLots.${String(index)}.inboundLotId`, code: ERROR_CODE.INVALID, message: '같은 입하 LOT 을 두 번 실었습니다.' });
    }
    seen.add(inboundLotId);
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function itemOf(id: bigint, { closed, rejected }: CloseInboundLotsResult, locale: MessageLocale): InboundLotBulkCloseItem {
  const inboundLotId = Number(id);
  const refusal = rejected.get(id);
  if (refusal !== undefined) return { inboundLotId, closed: false, error: errorOf(refusal, locale) };
  const done = closed.get(id);
  if (done === undefined) throw new Error(`입하 LOT ${String(id)} 의 마감 결과가 없다`);
  return { inboundLotId, closed: true, versionNo: done.versionNo, iqcRequestId: Number(done.iqcRequestId) };
}

/** 200 본문에 싣는 거절이라 오류 필터가 옮겨 주지 않는다 — 여기서 언어를 맞춘다. */
function errorOf(refusal: HttpException, locale: MessageLocale): { code: string; message: string } {
  if (refusal instanceof ConflictException) return { code: 'VERSION_CONFLICT', message: translateMessage(refusal.conflict.message, locale) };
  if (refusal instanceof ContractException) return { code: refusal.errors[0].code, message: translateMessage(refusal.errors[0].message, locale) };
  return { code: 'NOT_FOUND', message: translateMessage(refusal.message, locale) };
}
