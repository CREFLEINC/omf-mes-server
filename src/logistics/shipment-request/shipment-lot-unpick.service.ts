import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException, ERROR_CODE, field, one } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PrismaService } from '../../prisma/prisma.service';
import { oqcLotStatusesOf } from '../../quality/inspection/oqc-lot-result';
import type { LogisticsWriteActor } from '../logistics-write-actor';
import { LockedLot, lockLot, releaseLotPicks } from './shipment-lot-release';
import { ShipmentRequestQueryService } from './shipment-request-query.service';
import { ShipmentLotUnpickView, ShipmentRequestLineView } from './shipment-request-view';

export const LOT_NOT_UNPICKABLE = 'LOT_NOT_UNPICKABLE';
export const UNPICK_REASON_CODES = ['WRONG_SCAN', 'FIFO_VIOLATION', 'CUSTOMER_LOT_MISMATCH', 'OTHER'] as const;
export type UnpickReasonCode = (typeof UNPICK_REASON_CODES)[number];
/** 물리 `varchar(200)`. */
export const UNPICK_REASON_TEXT_MAX = 200;

export interface ShipmentLotUnpick {
  reasonCode: UnpickReasonCode;
  reasonText?: string | null;
}

export interface ShipmentLotUnpickResult {
  unpickedLot: ShipmentLotUnpickView;
  line: ShipmentRequestLineView;
}

/**
 * 피킹 빼기(PDA M-04-01 · omf-all-around#403) — 잘못 집은 LOT 을 지시서에서 뺀다. 한 트랜잭션에서 그 LOT 의 예약을 모두 풀고
 * (잔액 피킹분 → 가용) 피킹 LOT 행을 UNPICKED(시각·작업자·사유)로 둔다. ⭐ LOT 품질 상태·OQC 결과·출하 관리 코드는 그대로다 —
 * 같은 LOT 을 다시 집으면 그 지시서의 판정이 다시 적용된다. 라인은 다시 피킹을 받는다.
 * ⛔ PICKED 가 아니면(출하·교체·이미 뺌) · OQC 판정이 불합격이면(→ [교체]) 409 `LOT_NOT_UNPICKABLE`.
 */
@Injectable()
export class ShipmentLotUnpickService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly queries: ShipmentRequestQueryService,
  ) {}

  async unpick(shipmentRequestLotId: number, body: ShipmentLotUnpick, actor: LogisticsWriteActor): Promise<ShipmentLotUnpickResult> {
    const reason = reasonOf(body);
    const now = new Date();
    const { requestId, lineId } = await this.prisma.$transaction(async (tx) => {
      const lot = await lockLot(tx, shipmentRequestLotId);
      await assertUnpickable(tx, lot);
      await releaseLotPicks(tx, this.posting, lot);
      await tx.shipment_request_lot.update({
        where: { shipment_request_lot_id: lot.shipment_request_lot_id },
        data: {
          status_code: 'UNPICKED', unpicked_at: now, unpicked_worker_id: actor.workerId ?? null,
          unpick_reason_code: reason.code, unpick_reason_text: reason.text,
          updated_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId), updated_at: now, version_no: { increment: 1 },
        },
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: 'SHIPMENT_REQUEST_LOT', targetId: lot.shipment_request_lot_id, eventTypeCode: 'UNPICK',
        });
      }
      return { requestId: lot.shipment_request_id, lineId: lot.shipment_request_line_id };
    });

    const detail = await this.queries.get(Number(requestId));
    const line = (detail.lines ?? []).find((row) => row.shipmentRequestLineId === Number(lineId));
    const unpickedLot = line?.unpickedLots.find((row) => row.shipmentRequestLotId === shipmentRequestLotId);
    if (line === undefined || unpickedLot === undefined) throw new Error('뺀 피킹 LOT 을 다시 읽지 못했다');
    return { unpickedLot, line };
  }
}

/** 사유 — 기타는 글이 있어야 한다. 다른 사유의 글은 덧붙임으로 받는다. */
function reasonOf(body: ShipmentLotUnpick): { code: UnpickReasonCode; text: string | null } {
  const code = body?.reasonCode;
  if (!(UNPICK_REASON_CODES as readonly string[]).includes(code)) {
    throw one(field('reasonCode', ERROR_CODE.INVALID, '빼는 사유를 고르세요.'));
  }
  const text = typeof body.reasonText === 'string' && body.reasonText.trim() !== '' ? body.reasonText.trim() : null;
  if (text !== null && text.length > UNPICK_REASON_TEXT_MAX) {
    throw one(field('reasonText', ERROR_CODE.RANGE, `${UNPICK_REASON_TEXT_MAX}자까지 넣을 수 있습니다.`));
  }
  if (code === 'OTHER' && text === null) throw one(field('reasonText', ERROR_CODE.REQUIRED, '기타 사유를 적으세요.'));
  return { code, text };
}

async function assertUnpickable(tx: Prisma.TransactionClient, lot: LockedLot): Promise<void> {
  if (lot.status_code !== 'PICKED') {
    throw conflict(
      lot.status_code === 'SHIPPED' ? '출하가 완료된 LOT 은 뺄 수 없습니다.'
        : lot.status_code === 'REPLACED' ? '교체한 LOT 은 뺄 수 없습니다.' : '이미 피킹에서 뺀 LOT 입니다.',
    );
  }
  const status = (await oqcLotStatusesOf(tx, [lot.shipment_request_id])).get(lot.shipment_request_lot_id);
  if (status === 'REJECTED') throw conflict('출하검사 불합격 LOT 은 뺄 수 없습니다. [교체]로 바꾸세요.');
}

function conflict(message: string): ConflictException {
  return new ConflictException('user', message, { code: LOT_NOT_UNPICKABLE });
}
