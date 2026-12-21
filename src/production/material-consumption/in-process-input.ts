import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { InventoryPostingService, inProcessQty, lockInProcessRows, takeInProcess } from '../../core/inventory-posting';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { PrismaService } from '../../prisma/prisma.service';

/** 재공에서 바로 투입한 양을 빼는 원장의 거래 유형 — 원천은 그 투입 기록(`MATERIAL_CONSUMPTION`)이다. 출고 전표는 만들지 않는다. */
export const IN_PROCESS_INPUT_TRANSACTION = 'IN_PROCESS_INPUT';
const CONSUMPTION_DOCUMENT = 'MATERIAL_CONSUMPTION';

/** 재공에 남은 것이 없는 생산 LOT 의 투입 거절 문구 — 창고에 넣은 LOT 은 자재처럼 출고를 거쳐야 한다. */
export const NO_IN_PROCESS_STOCK_MESSAGE =
  '투입할 수 없는 LOT 입니다 — 재공에 남은 수량이 없습니다. 창고에 넣은 LOT 은 이 작업지시로 출고해야 투입할 수 있습니다.';

/** 그 LOT 이 지금 재공에 있는가 — 트랜잭션 밖의 길 고르기다. 수량은 전기 때 잠그고 다시 본다. */
export async function hasInProcessStock(prisma: Pick<PrismaService, 'inventory_balance'>, lotId: bigint): Promise<boolean> {
  const row = await prisma.inventory_balance.findFirst({
    where: { lot_id: lotId, available_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' }, warehouse: { warehouse_type_code: IN_PROCESS_WAREHOUSE } },
    select: { inventory_balance_id: true },
  });
  return row !== null;
}

export interface InProcessInput {
  materialConsumptionId: bigint;
  consumptionNo: string;
  plantId: bigint;
  itemId: bigint;
  lotId: bigint;
  qty: Prisma.Decimal;
  uomId: bigint;
  occurredAt: Date;
  /** 투입에는 영업일 칸이 없다 — 투입 시각의 공장 현지 날짜다(수신 시각이 아니라 재전송이 날짜를 바꾸지 않는다 · C-8). */
  businessDate: string;
  appUserId: number | undefined;
}

/**
 * 재공에 있는 생산 LOT 을 출고 없이 투입한다 — 투입 수량만큼 재공 재고에서 뺀다(사용자 결정 2026-12-08).
 * 재공 잔액을 잠근 채 판정하므로 두 W/O 가 같은 LOT 을 나눠 써도 합이 재공 수량을 넘지 못한다. 모자라면 400 이고 투입 기록도 서지 않는다.
 */
export async function postInProcessInput(tx: Prisma.TransactionClient, posting: InventoryPostingService, input: InProcessInput): Promise<void> {
  const rows = (await lockInProcessRows(tx, [input.lotId])).get(input.lotId);
  const left = inProcessQty(rows);
  const takes = takeInProcess(rows, input.qty);
  if (takes === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('inputQty', ERROR_CODE.NEGATIVE_BALANCE, `재공에 남은 수량(${left.toString()})보다 많이 투입할 수 없습니다.`),
    ]);
  }
  const posted = await posting.post(tx, {
    businessDate: input.businessDate,
    occurredAt: input.occurredAt,
    transactionTypeCode: IN_PROCESS_INPUT_TRANSACTION,
    // 투입 번호를 그대로 원장 번호로 쓴다 — 두 표를 사람이 맞대 볼 수 있다.
    transactionNo: input.consumptionNo,
    statusCode: 'POSTED',
    plantId: Number(input.plantId),
    sourceDocumentTypeCode: CONSUMPTION_DOCUMENT,
    sourceDocumentId: Number(input.materialConsumptionId),
    idempotencyKey: `${IN_PROCESS_INPUT_TRANSACTION}:${input.materialConsumptionId}`,
    ...(input.appUserId === undefined ? {} : { createdBy: input.appUserId }),
    lines: takes.map((take) => ({
      itemId: Number(input.itemId), lotId: Number(input.lotId), qty: take.qty.toNumber(), uomId: Number(input.uomId),
      from: take.from, ownershipTypeCode: 'OWNED',
    })),
  });
  if (posted.alreadyPosted) throw new Error(`재공 투입 원장이 이미 있다: 투입 ${input.materialConsumptionId}`);
}

/**
 * 재공에서 뺀 투입을 취소하면 뺀 재고를 같은 자리로 되돌린다 — 원 원장의 역전기다. 재공과 무관한 투입은 원장이 없어 아무것도 하지 않는다.
 */
export async function restoreInProcessInput(
  tx: Prisma.TransactionClient,
  posting: InventoryPostingService,
  cancelled: { materialConsumptionId: bigint; occurredAt: Date; appUserId: number | undefined },
): Promise<void> {
  const ledger = await tx.inventory_transaction.findFirst({
    where: {
      source_document_type_code: CONSUMPTION_DOCUMENT, source_document_id: cancelled.materialConsumptionId,
      transaction_type_code: IN_PROCESS_INPUT_TRANSACTION, reversal_of_transaction_id: null,
    },
    select: { inventory_transaction_id: true, business_date: true },
  });
  if (ledger === null) return;
  await posting.reverse(tx, {
    inventoryTransactionId: ledger.inventory_transaction_id,
    businessDate: ledger.business_date.toISOString().slice(0, 10),
    occurredAt: cancelled.occurredAt,
    ...(cancelled.appUserId === undefined ? {} : { createdBy: cancelled.appUserId }),
  });
}
