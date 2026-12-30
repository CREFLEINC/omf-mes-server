import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { NotificationEmitter } from '../notification';

/**
 * T10 IQC 수입검사 — 입하 1건에 한 번(LOT 수를 내용에), `POST /trace/lots` 단건 등록은 LOT 1건
 * (omf-all-around#190 · plan 확정 항목 3). 공장 = LOT 공장(입하 공장과 같다).
 * 입하 등록(물류)과 LOT 등록(추적)이 함께 부른다 — IQC 의뢰를 세우는 `createWithin` 과 같은 코어에 둔다.
 */
@Injectable()
export class IqcHandoverNotifier {
  constructor(private readonly emitter: NotificationEmitter) {}

  async notify(
    tx: Prisma.TransactionClient,
    input: {
      aggregateTypeCode: 'INBOUND_RECEIPT' | 'LOT';
      aggregateId: bigint;
      plantId: bigint;
      receiptNo: string;
      lotCount: number;
      inboundReceiptId: bigint;
      /** 같은 입하에 IQC 요청이 다시 서는 경로(입하 LOT 마감) — 앞선 알림이 있어도 다시 알린다. */
      repeatable?: boolean;
    },
  ): Promise<void> {
    await this.emitter.guarded(tx, `IQC_INSPECTION_REQUESTED ${input.aggregateTypeCode} ${input.aggregateId}`, async () => {
      const receipt = await tx.inbound_receipt.findUnique({
        where: { inbound_receipt_id: input.inboundReceiptId },
        select: { partner: { select: { partner_name: true } } },
      });
      await this.emitter.emitHandover(tx, {
        alertTypeCode: 'IQC_INSPECTION_REQUESTED',
        plantId: input.plantId,
        aggregateTypeCode: input.aggregateTypeCode,
        aggregateId: input.aggregateId,
        occurredAt: new Date(),
        values: {
          receipt_no: input.receiptNo,
          lot_count: input.lotCount,
          supplier: receipt?.partner.partner_name,
        },
        ...(input.repeatable === true ? { repeatable: true } : {}),
      });
    }, undefined);
  }

  /**
   * 입하 마감이 세운 IQC 요청들 — 입하마다 한 건. 마감 취소 뒤 다시 마감하면 같은 입하에 새 요청이 서므로 앞선 알림이 있어도 다시 알린다.
   */
  async notifyClosedReceipts(
    tx: Prisma.TransactionClient,
    plantId: bigint,
    receipts: readonly { inboundReceiptId: bigint; receiptNo: string; lotCount: number }[],
  ): Promise<void> {
    if (receipts.length === 0) return;
    await this.emitter.guarded(tx, `IQC_INSPECTION_REQUESTED INBOUND_RECEIPT ${receipts.length}건`, async () => {
      const rows = await tx.inbound_receipt.findMany({
        where: { inbound_receipt_id: { in: receipts.map((receipt) => receipt.inboundReceiptId) } },
        select: { inbound_receipt_id: true, partner: { select: { partner_name: true } } },
      });
      const supplierOf = new Map(rows.map((row) => [row.inbound_receipt_id, row.partner.partner_name]));
      await this.emitter.emitHandoverBatch(tx, {
        alertTypeCode: 'IQC_INSPECTION_REQUESTED', plantId, aggregateTypeCode: 'INBOUND_RECEIPT', occurredAt: new Date(),
        items: receipts.map((receipt) => ({
          aggregateId: receipt.inboundReceiptId,
          values: { receipt_no: receipt.receiptNo, lot_count: receipt.lotCount, supplier: supplierOf.get(receipt.inboundReceiptId) },
        })),
      });
    }, undefined);
  }

  /**
   * 공장간 이동 도착 검사(사용자 결정 2026-12-25) — 도착 한 건에 한 번, 받는 공장의 IQC 담당자에게. 문구 틀은 입하와 같아
   * 입하 번호 자리에 이동 번호, 공급사 자리에 보낸 공장을 싣는다.
   */
  async notifyTransferArrival(
    tx: Prisma.TransactionClient,
    input: { stockTransferId: bigint; stockTransferNo: string; plantId: bigint; lotCount: number; fromPlantName: string },
  ): Promise<void> {
    await this.emitter.emitHandover(tx, {
      alertTypeCode: 'IQC_INSPECTION_REQUESTED',
      plantId: input.plantId,
      aggregateTypeCode: 'STOCK_TRANSFER',
      aggregateId: input.stockTransferId,
      occurredAt: new Date(),
      values: { receipt_no: input.stockTransferNo, lot_count: input.lotCount, supplier: input.fromPlantName },
    });
  }
}
