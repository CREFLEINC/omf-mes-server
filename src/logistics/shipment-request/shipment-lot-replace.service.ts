import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotQualityStatusService, productionRootOf } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { createIqcNonconformanceWithin } from '../../quality/inspection/iqc-nonconformance';
import { oqcLotDecidingResult, oqcLotStatusesOf } from '../../quality/inspection/oqc-lot-result';
import type { LogisticsWriteActor } from '../logistics-write-actor';
import { LockedLot, lockLot, releaseLotPicks } from './shipment-lot-release';
import { ShipmentRequestQueryService } from './shipment-request-query.service';
import { ShipmentRequestLineView, ShipmentRequestLotView } from './shipment-request-view';
import { siteToday } from '../../planning/routing/routing.service';

export const LOT_NOT_REJECTED = 'LOT_NOT_REJECTED';
const PICKED = 'PICKED';
const REPLACED = 'REPLACED';
const UNPICKED = 'UNPICKED';

export interface ShipmentLotReplaceResult {
  replacedLot: ShipmentRequestLotView;
  nonconformanceNo: string | null;
  line: ShipmentRequestLineView;
}


/**
 * OQC 불합격 피킹 LOT 교체(PDA [교체] · 피처 010 R-4·R-6 · FR-013·014). 한 트랜잭션에서:
 * 그 LOT 의 예약 전부 해제(잔액 picked → 가용, 예약 consumed → released) · 피킹 LOT 행 REPLACED(근거 결과·부적합·작업자·시각) ·
 * LOT 불량(C6 `inspection-rejected`) · 부적합 1건(PENDING_DECISION, 의뢰 = OQC 의뢰). 지시서는 바뀌지 않고 라인이 다시 피킹을 받는다.
 * ⛔ 판정이 불합격이 아니면(교체 전에 재검 합격이 들어온 경우 포함)·PICKED 가 아니면(출하 완료 뒤 포함) 409 `LOT_NOT_REJECTED`.
 */
@Injectable()
export class ShipmentLotReplaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly numbering: NumberingService,
    private readonly qualities: LotQualityStatusService,
    private readonly queries: ShipmentRequestQueryService,
  ) {}

  async replace(shipmentRequestLotId: number, actor: LogisticsWriteActor): Promise<ShipmentLotReplaceResult> {
    const now = new Date();
    // ⛔ 채번은 트랜잭션 «밖»이다(P2024). 교체가 막히면 결번이 남는다(결번 허용).
    const nonconformanceNo = await this.numbering.next('NONCONFORMANCE', null, siteToday(now));
    const { requestId, lineId, created } = await this.prisma.$transaction(async (tx) => {
      const lot = await lockLot(tx, shipmentRequestLotId);
      const judged = await assertRejected(tx, lot);
      await releaseLotPicks(tx, this.posting, lot);
      const root = (await productionRootOf(tx, [lot.lot_id])).get(lot.lot_id);
      const ncId = await createIqcNonconformanceWithin(tx, {
        nonconformanceNo,
        inspectionResultId: judged.inspectionResultId,
        inspectionRequestId: judged.inspectionRequestId,
        request: {
          inspection_type_code: 'OQC', lot_id: lot.lot_id, item_id: lot.item_id, uom_id: lot.uom_id,
          // 원래 W/O 가 있어야 재작업 W/O 를 발행할 수 있다(사용자 결정 2026-12-16).
          work_order_id: root?.workOrderId ?? null,
        },
        lotIds: [lot.lot_id],
        qty: Number(lot.picked_qty),
        appUserId: actor.appUserId,
        at: now,
        title: '출하검사 불합격 — 출하 피킹 LOT 교체',
      });
      await tx.shipment_request_lot.update({
        where: { shipment_request_lot_id: lot.shipment_request_lot_id },
        data: {
          status_code: REPLACED, replaced_at: now, replaced_worker_id: actor.workerId ?? null,
          replace_inspection_result_id: judged.inspectionResultId, replace_nonconformance_id: ncId,
          updated_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId), version_no: { increment: 1 },
        },
      });
      await this.qualities.moveWithin(tx, [lot.lot_id], 'inspection-rejected', {
        ...(actor.appUserId === undefined ? { changedWorkerId: actor.workerId } : { changedBy: BigInt(actor.appUserId) }),
        changedAt: now, sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: judged.inspectionResultId,
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: 'SHIPMENT_REQUEST_LOT', targetId: lot.shipment_request_lot_id, eventTypeCode: 'REPLACE',
        });
      }
      return { requestId: lot.shipment_request_id, lineId: lot.shipment_request_line_id, created: ncId !== null };
    });

    const detail = await this.queries.get(Number(requestId));
    const line = (detail.lines ?? []).find((row) => row.shipmentRequestLineId === Number(lineId));
    const replacedLot = line?.lots.find((row) => row.shipmentRequestLotId === shipmentRequestLotId);
    if (line === undefined || replacedLot === undefined) throw new Error('교체한 피킹 LOT 을 다시 읽지 못했다');
    return { replacedLot, nonconformanceNo: created ? nonconformanceNo : null, line };
  }
}


async function assertRejected(
  tx: Prisma.TransactionClient,
  lot: LockedLot,
): Promise<{ inspectionResultId: bigint; inspectionRequestId: bigint }> {
  if (lot.status_code !== PICKED) {
    throw conflict(lot.status_code === REPLACED ? '이미 교체한 LOT 입니다.'
      : lot.status_code === UNPICKED ? '피킹에서 뺀 LOT 입니다.' : '출하가 완료된 LOT 은 교체할 수 없습니다.');
  }
  const status = (await oqcLotStatusesOf(tx, [lot.shipment_request_id])).get(lot.shipment_request_lot_id);
  const judged = await oqcLotDecidingResult(tx, lot.shipment_request_id, lot.item_id, lot.lot_id);
  if (status === 'REJECTED' && judged !== null) return judged;
  if (status === 'ACCEPTED') throw conflict('교체 전에 이 LOT 의 재검 합격이 들어와 교체할 필요가 없습니다.');
  throw conflict('출하검사 불합격 LOT 만 교체할 수 있습니다.');
}

function conflict(message: string): ConflictException {
  return new ConflictException('user', message, { code: LOT_NOT_REJECTED });
}
