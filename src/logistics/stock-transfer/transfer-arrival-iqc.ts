import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { INITIAL_LOT_STATUS, INSPECTION_HOLD_REASON, IqcHandoverNotifier, LotHoldService, LotQualityStatusService } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { findInspectionPlanVersion, incomingInspectionNeeded } from '../../core/quality/inspection-plan-version';
import { PrismaService } from '../../prisma/prisma.service';
import { TRANSFER_ARRIVAL_TARGET } from '../../quality/inspection/inspection-request-lots';
import { LogisticsWriteActor } from '../logistics-write-actor';

type Tx = Prisma.TransactionClient;

/** 도착 확정이 세울 검사 의뢰 하나(품목마다) — 번호는 트랜잭션 «밖»에서 받는다(P-41). */
export interface ArrivalInspectionPlan {
  itemId: bigint;
  requestNo: string;
  planVersionId: bigint | null;
}

/** 계약 `StockTransferArrivalInspection`. */
export interface ArrivalInspectionView {
  inspectionRequestId: number;
  inspectionRequestNo: string;
  itemId: number;
  lotCount: number;
}

export interface ArrivedLot { itemId: bigint; lotId: bigint; uomId: bigint; qty: Prisma.Decimal }

/**
 * 공장간 이동 도착 검사(사용자 결정 2026-12-25) — 다른 공장에서 온 자재를 받는 공장이 「도착 한 건의 품목마다 한 번」 수입검사한다.
 * 검사가 필요한지는 입하와 같은 규칙이다(품목이 수입검사 대상이고 그날의 IQC 기준이 기본 생략이 아닐 때). 필요 없는 품목은 의뢰를
 * 세우지 않고 도착과 함께 바로 쓴다.
 * ⛔ LOT 의 `inbound_lot_id` 는 건드리지 않는다 — 보낸 공장의 최종 마감 · 구매입고 · 역추적이 그 연결을 쓴다.
 */
@Injectable()
export class TransferArrivalIqcService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly holds: LotHoldService,
    private readonly quality: LotQualityStatusService,
    private readonly notices: IqcHandoverNotifier,
  ) {}

  /**
   * 트랜잭션 «밖» — 받는 품목 가운데 검사가 필요한 것마다 의뢰 번호를 받는다. 같은 공장 이동 · 이미 도착한 이동 · 없는 이동은 빈 목록이다
   * (거절은 도착 확정이 한다). 본문의 줄이 이 전표 것이 아니면 세지 않는다.
   * 공장간 반송도 빈 목록이다 — 받는 공장의 도착 검사가 이미 불합격으로 판정한 자재가 불량창고로 돌아오는 것이라 다시 검사하지 않는다.
   */
  async plan(stockTransferId: number, body: { businessDate: string; lines: { stockTransferLineId: number; receivedQty: number }[] }): Promise<ArrivalInspectionPlan[]> {
    const transfer = await this.prisma.stock_transfer.findUnique({
      where: { stock_transfer_id: BigInt(stockTransferId) },
      select: {
        received_at: true, return_decision_id: true,
        warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { plant_id: true } },
        warehouse_stock_transfer_to_warehouse_idTowarehouse: { select: { plant_id: true } },
        stock_transfer_line: { select: { stock_transfer_line_id: true, item_id: true, item: { select: { inspection_required: true } } } },
      },
    });
    if (transfer === null || transfer.received_at !== null || transfer.return_decision_id !== null) return [];
    const toPlantId = transfer.warehouse_stock_transfer_to_warehouse_idTowarehouse.plant_id;
    if (transfer.warehouse_stock_transfer_from_warehouse_idTowarehouse.plant_id === toPlantId) return [];
    const received = new Set(body.lines.filter((line) => line.receivedQty !== 0).map((line) => BigInt(line.stockTransferLineId)));
    const required = new Map<bigint, boolean>();
    for (const line of transfer.stock_transfer_line) {
      if (received.has(line.stock_transfer_line_id)) required.set(line.item_id, line.item.inspection_required);
    }
    const plans: ArrivalInspectionPlan[] = [];
    for (const itemId of [...required.keys()].sort((a, b) => (a < b ? -1 : 1))) {
      if (!(await incomingInspectionNeeded(this.prisma, itemId, required.get(itemId) as boolean, body.businessDate))) continue;
      plans.push({
        itemId,
        planVersionId: await findInspectionPlanVersion(this.prisma, 'IQC', Number(itemId), body.businessDate),
        requestNo: await this.numbering.next('INSPECTION_REQUEST', toPlantId, body.businessDate),
      });
    }
    return plans;
  }

  /**
   * 도착 전기와 «같은 트랜잭션» — 품목마다 의뢰를 세우고 그 LOT 을 묶은 뒤 검사 대기(C36)로 옮기고 수입검사 대기 보류를 건다.
   * LOT 은 도착 확정이 공장을 옮기며 이미 잠갔다. 이동 중에 다른 보류로 상태가 바뀐 LOT 은 상태를 그대로 두고 보류만 더한다.
   */
  async openWithin(
    tx: Tx,
    input: {
      plans: ArrivalInspectionPlan[]; stockTransferId: bigint; stockTransferNo: string; toPlantId: bigint; fromPlantName: string;
      arrived: ArrivedLot[]; at: Date; actor: LogisticsWriteActor;
    },
  ): Promise<ArrivalInspectionView[]> {
    const views: ArrivalInspectionView[] = [];
    const { actor } = input;
    const by = actor.appUserId === undefined ? null : BigInt(actor.appUserId);
    for (const plan of input.plans) {
      const lots = input.arrived.filter((lot) => lot.itemId === plan.itemId);
      if (lots.length === 0) continue;
      const lotIds = [...new Set(lots.map((lot) => lot.lotId))].sort((a, b) => (a < b ? -1 : 1));
      const request = await tx.inspection_request.create({
        data: {
          inspection_request_no: plan.requestNo, inspection_type_code: 'IQC', inspection_plan_version_id: plan.planVersionId,
          target_type_code: TRANSFER_ARRIVAL_TARGET, target_id: input.stockTransferId, stock_transfer_id: input.stockTransferId,
          inbound_lot_id: null, lot_id: null, item_id: plan.itemId, uom_id: lots[0].uomId,
          target_qty: lots.reduce((sum, lot) => sum.plus(lot.qty), new Prisma.Decimal(0)),
          status_code: 'REQUESTED', requested_at: input.at, created_by: by,
        },
        select: { inspection_request_id: true },
      });
      await tx.inspection_request_lot.createMany({ data: lotIds.map((lotId) => ({ inspection_request_id: request.inspection_request_id, lot_id: lotId })) });
      await this.quality.moveWithin(tx, lotIds, 'transfer-arrival-inspection', {
        ...(actor.appUserId === undefined ? { changedWorkerId: actor.workerId } : { changedBy: BigInt(actor.appUserId) }), changedAt: input.at,
        sourceDocumentTypeCode: 'INSPECTION_REQUEST', sourceDocumentId: request.inspection_request_id,
      });
      const locked = await this.holds.lockLotsWithin(tx, lotIds);
      await this.holds.holdWithin(
        tx, locked,
        lotIds.map((lotId) => ({ lotId, reasonCode: INSPECTION_HOLD_REASON, targetLotStatusCode: INITIAL_LOT_STATUS })),
        actor.appUserId === undefined ? { workerId: actor.workerId, at: input.at } : { by: BigInt(actor.appUserId), at: input.at },
      );
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: 'INSPECTION_REQUEST', targetId: request.inspection_request_id, eventTypeCode: 'CREATED',
        });
      }
      views.push({
        inspectionRequestId: Number(request.inspection_request_id), inspectionRequestNo: plan.requestNo, itemId: Number(plan.itemId), lotCount: lotIds.length,
      });
    }
    if (views.length > 0) {
      await this.notices.notifyTransferArrival(tx, {
        stockTransferId: input.stockTransferId, stockTransferNo: input.stockTransferNo, plantId: input.toPlantId,
        lotCount: views.reduce((sum, view) => sum + view.lotCount, 0), fromPlantName: input.fromPlantName,
      });
    }
    return views;
  }
}
