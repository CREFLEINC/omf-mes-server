import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { INSPECTION_HOLD_REASON, LotHoldService } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { IqcRejectedHandoverNotifier } from '../../quality/inspection/iqc-rejected-handover';
import { LogisticsWriteActor } from '../logistics-write-actor';

const NONCONFORMANCE = 'NONCONFORMANCE';
const PENDING_DECISION = 'PENDING_DECISION';
const DEFECTIVE = 'DEFECTIVE';

export interface ReturnedLot {
  lotId: bigint;
  qty: Prisma.Decimal;
  uomId: bigint;
}

/**
 * 공장간 반송이 도착하면 보낸 공장에 「돌아온 불량」 부적합을 세운다(사용자 결정 2026-12-25). 보낸 공장의 품질 담당이
 * 폐기 · 공급사 반품 · 정상(오판정)을 정한다 — 불량창고 재고로만 두면 누가 처리할지 남지 않는다.
 * - 반송 한 건은 반품 처분 하나의 것이라 품목이 하나다 — 부적합도 하나다.
 * - 검사 의뢰 · 검사 결과는 받는 공장의 원래 부적합 것을 물려받는다(선별로 떼어 낸 부적합과 같다). 불량을 찾은 검사가 그것이고,
 *   수입검사 부적합으로 다뤄져 공급사 반품이 되고 그 폐기 · 재등록이 ERP 로 나가지 않는다(`incoming-rejection.ts`).
 * - LOT 에 수입검사 대기 보류를 다시 건다 — 받는 공장의 반품 처분이 닫았다. 공급사 입하에서 불합격해 불량창고에 있는 LOT 과 같은 모양이라야
 *   뒤 처리가 같은 길을 탄다: 폐기 · 반품 처분이 보류를 닫고, 정상 처분은 재고 재등록이 보류를 닫으며 일반 창고로 옮긴다.
 * - 원래 부적합은 반송 전표의 반품 처분으로 되짚는다. ⛔ `source_nonconformance_id` 에 적지 않는다 — 그 칸은 선별로 생긴 부적합을 뜻한다.
 */
@Injectable()
export class ReturnedDefectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly holds: LotHoldService,
    private readonly notices: IqcRejectedHandoverNotifier,
  ) {}

  /** 트랜잭션 «밖» — 반송의 도착이면 부적합 번호를 받는다. 반송이 아니거나 이미 도착했으면 `undefined`(번호를 태우지 않는다). */
  async plan(stockTransferId: number, businessDate: string): Promise<string | undefined> {
    const transfer = await this.prisma.stock_transfer.findUnique({
      where: { stock_transfer_id: BigInt(stockTransferId) }, select: { received_at: true, return_decision_id: true },
    });
    if (transfer === null || transfer.received_at !== null || transfer.return_decision_id === null) return undefined;
    return this.numbering.next(NONCONFORMANCE, null, businessDate);
  }

  /** 도착 전기와 «같은 트랜잭션» — 받은 LOT 을 담은 판정 대기 부적합 하나. */
  async openWithin(tx: Prisma.TransactionClient, input: {
    nonconformanceNo: string; stockTransferId: bigint; returnDecisionId: bigint; lots: readonly ReturnedLot[]; at: Date; actor: LogisticsWriteActor;
  }): Promise<bigint> {
    const { nonconformance: origin } = await tx.disposition_decision.findUniqueOrThrow({
      where: { disposition_decision_id: input.returnDecisionId },
      select: {
        nonconformance: {
          select: { nonconformance_no: true, item_id: true, inspection_result_id: true, inspection_request_id: true, severity_code: true, description: true },
        },
      },
    });
    const { actor } = input;
    const by = actor.appUserId === undefined ? null : BigInt(actor.appUserId);
    const created = await tx.nonconformance.create({
      data: {
        nonconformance_no: input.nonconformanceNo,
        item_id: origin.item_id,
        inspection_result_id: origin.inspection_result_id,
        inspection_request_id: origin.inspection_request_id,
        return_stock_transfer_id: input.stockTransferId,
        severity_code: origin.severity_code,
        description: `공장간 반송(${origin.nonconformance_no}) — ${origin.description}`,
        status_code: PENDING_DECISION,
        opened_at: input.at,
        created_by: by,
        updated_by: by,
      },
      select: { nonconformance_id: true },
    });
    await tx.nonconformance_lot.createMany({
      data: input.lots.map((lot) => ({
        nonconformance_id: created.nonconformance_id, lot_id: lot.lotId, affected_qty: lot.qty, uom_id: lot.uomId,
        // 반송은 LOT 상태를 옮기지 않는다 — 받는 공장에서 불량이 된 그대로 돌아온다.
        quality_status_before_code: DEFECTIVE, quality_status_after_code: DEFECTIVE, created_by: by,
      })),
    });
    const lotIds = input.lots.map((lot) => lot.lotId).sort((a, b) => (a < b ? -1 : 1));
    await this.holds.holdWithin(
      tx, await this.holds.lockLotsWithin(tx, lotIds),
      lotIds.map((lotId) => ({ lotId, reasonCode: INSPECTION_HOLD_REASON, targetLotStatusCode: DEFECTIVE })),
      actor.appUserId === undefined ? { workerId: actor.workerId, at: input.at } : { by: BigInt(actor.appUserId), at: input.at },
    );
    // 보낸 공장의 담당자에게 「검사 불합격(IQC)」 인계 알림 — 처분을 기다리는 불합격 자재가 생겼다. LOT 은 이미 이 공장 소속이다.
    const transfer = await tx.stock_transfer.findUniqueOrThrow({
      where: { stock_transfer_id: input.stockTransferId },
      select: { stock_transfer_no: true, warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { plant: { select: { plant_name: true } } } } },
    });
    await this.notices.returnedFromPlant(
      tx,
      await tx.lot.findMany({ where: { lot_id: { in: lotIds } }, orderBy: { lot_id: 'asc' }, select: { lot_id: true, lot_no: true, initial_qty: true } }),
      { stockTransferNo: transfer.stock_transfer_no, plantName: transfer.warehouse_stock_transfer_from_warehouse_idTowarehouse.plant.plant_name },
    );
    return created.nonconformance_id;
  }
}
