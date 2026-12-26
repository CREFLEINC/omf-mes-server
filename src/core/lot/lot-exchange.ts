import { Prisma } from '@prisma/client';

import { TRANSITIONS } from '../document-state/transitions';
import type { InventoryPostingService, PostingLine } from '../inventory-posting';
import { LockedBalanceRow, lockBalancesByLots, withoutInTransit } from '../inventory-posting/balance-lock';

type Tx = Prisma.TransactionClient;

/**
 * 불량을 빼고 다른 LOT 의 제품을 채운 원장의 거래 유형(사용자 결정 2026-12-25) — 분리(`LOT_SPLIT`)와 갈라 수불에서 따로 보이게 한다.
 * ERP 로 보내지 않는다: ERP 는 LOT 을 모르고, 채울 제품은 ERP 가 같은 창고로 보는 곳에서만 가져온다.
 */
export const LOT_EXCHANGE_TRANSACTION = 'LOT_EXCHANGE';

const VOIDED = TRANSITIONS['trace.lot.lifecycle_status_code']['lot-oqc-cancelled'];

export interface LotExchangeInput {
  /** 불량을 빼고 제품을 채우는 LOT 과 그 자리. */
  lotId: bigint;
  locationId: bigint;
  removedQty: Prisma.Decimal;
  /** 뺀 불량을 담을 LOT — 호출자가 `splitLotWithin` 으로 먼저 만든다. */
  defectLotId: bigint;
  refills: readonly { lotId: bigint; locationId: bigint; qty: Prisma.Decimal }[];
  uomId: bigint;
  /** ⛔ 본문 값 그대로다 — 서버가 수신 시각으로 다시 잡지 않는다(C-8). */
  businessDate: string;
  occurredAt: Date;
  sourceDocumentTypeCode: string;
  sourceDocumentId: bigint;
  transactionNo: string;
  createdBy?: number;
}

/**
 * 한 LOT 에서 불량을 떼어 불량 LOT 으로, 다른 LOT 의 제품을 그 자리로 옮기는 원장 한 건 — 되돌릴 때 `reverse()` 한 번으로 모두 돌아간다.
 * 불량 LOT 은 뺀 자리에 한 줄로 선다 — 품질 상태가 다른 잔액에서 빼도 먼저 담긴 줄에 더한다. 두 줄이면 폐기 출고와 재고 이동이
 * 어느 줄을 낼지 정하지 못해 막히고, 불량인지는 잔액이 아니라 LOT 상태가 말한다.
 * 채운 제품은 불량이 빠진 잔액 행(위치 · 품질 · 재고 상태)으로 들어간다.
 * ⛔ LOT 행은 호출자가 id 순으로 먼저 잠근다. 수량이 모자란지도 호출자가 먼저 걸러 이유를 알린다 — 여기서 모자라면 던진다.
 */
export async function exchangeLotStockWithin(tx: Tx, posting: InventoryPostingService, input: LotExchangeInput): Promise<void> {
  const rows = withoutInTransit(await lockBalancesByLots(tx, [input.lotId, input.defectLotId, ...input.refills.map((refill) => refill.lotId)]));
  const removed = takeFrom(rows, input.lotId, input.locationId, input.removedQty);
  const home = removed[0].row;
  const pool = rows.find((row) => row.lotId === input.defectLotId && row.locationId === input.locationId) ?? home;
  const moves = [
    ...removed.map((take) => ({ ...take, toLotId: input.defectLotId, to: pool })),
    ...input.refills.flatMap((refill) =>
      takeFrom(rows, refill.lotId, refill.locationId, refill.qty).map((take) => ({ ...take, toLotId: input.lotId, to: home }))),
  ];
  const posted = await posting.post(tx, {
    businessDate: input.businessDate,
    occurredAt: input.occurredAt,
    transactionTypeCode: LOT_EXCHANGE_TRANSACTION,
    transactionNo: input.transactionNo,
    statusCode: 'POSTED',
    plantId: Number(home.plantId),
    sourceDocumentTypeCode: input.sourceDocumentTypeCode,
    sourceDocumentId: Number(input.sourceDocumentId),
    idempotencyKey: `${LOT_EXCHANGE_TRANSACTION}:${input.transactionNo}`,
    ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
    // 원장 한 줄은 LOT 하나라 옮김 하나가 나간 줄과 들어온 줄 둘이다.
    lines: moves.flatMap(({ row, qty, toLotId, to }): PostingLine[] => {
      const common = {
        itemId: Number(row.itemId), qty: qty.toNumber(), uomId: Number(input.uomId), ownershipTypeCode: row.ownership_type_code,
        ...(row.owner_partner_id === null ? {} : { ownerPartnerId: Number(row.owner_partner_id) }),
      };
      return [{ ...common, lotId: Number(row.lotId), from: endpointOf(row) }, { ...common, lotId: Number(toLotId), to: endpointOf(to) }];
    }),
  });
  if (posted.alreadyPosted) throw new Error(`교환 원장이 이미 있다: ${input.transactionNo}`);
}

/**
 * 교환을 되돌린다 — 뺀 불량은 원래 LOT 으로, 채운 제품은 가져온 LOT 의 원래 자리로 돌아간다.
 * 불량 LOT 은 그대로 둔다: 다른 판정이 뺀 불량이 남아 있을 수 있다. 비었으면 호출자가 `voidExchangedLotWithin` 으로 폐번한다.
 * ⛔ LOT 행은 호출자가 id 순으로 먼저 잠그고, 그 뒤 재고가 움직이지 않았는지도 호출자가 먼저 거른다.
 */
export async function reverseLotExchangeWithin(
  tx: Tx, posting: InventoryPostingService,
  input: Pick<LotExchangeInput, 'occurredAt' | 'sourceDocumentTypeCode' | 'sourceDocumentId'>,
): Promise<void> {
  const exchanged = await tx.inventory_transaction.findFirstOrThrow({
    where: {
      source_document_type_code: input.sourceDocumentTypeCode, source_document_id: input.sourceDocumentId,
      transaction_type_code: LOT_EXCHANGE_TRANSACTION, reversal_of_transaction_id: null,
    },
    select: { inventory_transaction_id: true, business_date: true },
  });
  const { alreadyReversed } = await posting.reverse(tx, {
    inventoryTransactionId: exchanged.inventory_transaction_id, businessDate: exchanged.business_date.toISOString().slice(0, 10), occurredAt: input.occurredAt,
  });
  if (alreadyReversed) throw new Error(`이미 되돌린 교환이다: ${input.sourceDocumentTypeCode} ${input.sourceDocumentId}`);
}

/** 되돌려서 빈 불량 LOT 을 폐번한다. 계보(SPLIT 행)는 지우지 않는다: 실제로 나뉘었다가 돌아갔다. ⛔ LOT 행은 호출자가 먼저 잠근다. */
export async function voidExchangedLotWithin(
  tx: Tx, input: Pick<LotExchangeInput, 'defectLotId' | 'occurredAt' | 'sourceDocumentTypeCode' | 'sourceDocumentId'>,
): Promise<void> {
  const { lifecycle_status_code: from } = await tx.lot.findUniqueOrThrow({ where: { lot_id: input.defectLotId }, select: { lifecycle_status_code: true } });
  // 생애가 NULL 인 LOT 을 나눴으면 불량 LOT 도 NULL 이다 — 전이표 `from` 에 못 적어 여기서 받는다.
  if (from !== null && !VOIDED.from.includes(from)) throw new Error(`폐번할 수 없는 생애다(${from}): LOT ${input.defectLotId}`);
  await tx.lot.update({ where: { lot_id: input.defectLotId }, data: { lifecycle_status_code: VOIDED.to, version_no: { increment: 1 }, updated_at: input.occurredAt } });
  await tx.lot_lifecycle_history.create({ data: {
    source_document_type_code: input.sourceDocumentTypeCode, source_document_id: input.sourceDocumentId, lot_id: input.defectLotId, from_lifecycle_status_code: from, to_lifecycle_status_code: VOIDED.to,
    transition_code: VOIDED.transitionCode as string, changed_at: input.occurredAt,
  } });
}

/** 그 자리의 쓸 수 있는 재고에서 `qty` 를 덜어 낸다 — 품질 상태로 갈린 잔액 행이면 앞 행부터다. */
function takeFrom(rows: readonly LockedBalanceRow[], lotId: bigint, locationId: bigint, qty: Prisma.Decimal) {
  const takes: { row: LockedBalanceRow; qty: Prisma.Decimal }[] = [];
  let left = qty;
  for (const row of rows) {
    if (row.lotId !== lotId || row.locationId !== locationId) continue;
    const part = Prisma.Decimal.min(left, row.available_qty ?? 0);
    if (part.lte(0)) continue;
    takes.push({ row, qty: part });
    left = left.minus(part);
  }
  if (left.greaterThan(0) || takes.length === 0) throw new Error(`옮길 재고가 모자라다: LOT ${lotId} · 위치 ${locationId}`);
  return takes;
}

const endpointOf = (row: LockedBalanceRow) => ({
  warehouseId: Number(row.warehouseId), locationId: Number(row.locationId),
  qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
});
