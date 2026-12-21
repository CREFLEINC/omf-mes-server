import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LockedBalanceRow } from '../../core/inventory-posting/balance-lock';
import { PICKING_SPLIT_SOURCE, lockLotSplitFamilies, splitLotWithin } from '../../core/lot';
import { itemPackages } from '../../core/material-issue/package-rounding';
import { MAX_PIECES_PER_ISSUE, bagOf, bagPieces } from '../goods-issue/issue-split';

type Tx = Prisma.TransactionClient;

const LOT_SPLIT_TRANSACTION = 'LOT_SPLIT';
const PICKING_LINE = 'PICKING_LINE';
const FIELD = 'pickedQty';
const MATERIAL_LOT = 'MATERIAL';

export interface PickSplitInput {
  pickingLineId: bigint;
  pickingOrderNo: string;
  lineNo: number;
  lotId: bigint;
  uomId: bigint;
  delta: Prisma.Decimal;
  /** 잠근 원래 LOT 잔액 행 — 소포장이 같은 위치·차원으로 생긴다. */
  balance: LockedBalanceRow;
  businessDate: string;
  occurredAt: Date;
  appUserId?: number;
}

/**
 * 피킹 때 소포장 분할(사용자 결정 2026-12-21 · R1) — 늘어난 양을 소포장 LOT 으로 떼어 같은 위치로 옮기고 소포장에 집힘을 건다.
 * 나누지 않으면 `false` 다 — 호출자가 원래 LOT 에 집힘을 건다.
 * - 소포장이 있는 자재 LOT 만 나눈다(`bagOf`). 소포장이 없거나 크기가 1이면 나누지 않고 출고 때 지금처럼 나눈다 —
 *   한 덩어리로 떼면 통째로만 나가 여러 번에 못 낸다(사용자 결정 2026-12-21 A안).
 * - LOT 재고를 모두 집는데 LOT 전체가 소포장 하나 이하면 나눠도 실물이 그대로라 나누지 않는다(출고 분할과 같다).
 * - 예약이 걸린 줄은 나누지 않는다 — 예약은 원래 LOT 에 걸려 있다(오늘은 거는 곳이 없다 · 문의 045).
 */
export async function pickIntoBags(
  tx: Tx, posting: InventoryPostingService, input: PickSplitInput, reserved: boolean,
): Promise<boolean> {
  if (reserved || !input.delta.greaterThan(0)) return false;
  const lot = await tx.lot.findUniqueOrThrow({
    where: { lot_id: input.lotId },
    select: { lot_no: true, item_id: true, lot_type_code: true, uom_id: true, package_uom_id: true, qty_per_package: true },
  });
  if (lot.lot_type_code !== MATERIAL_LOT) return false;
  const bag = bagOf(lot, (await itemPackages(tx, [lot.item_id], input.businessDate)).get(lot.item_id), input.uomId);
  if (bag === null) return false;
  const [{ on_hand }] = await tx.$queryRaw<{ on_hand: Prisma.Decimal | null }[]>`
    SELECT SUM(on_hand_qty) AS on_hand FROM inventory.inventory_balance WHERE lot_id = ${input.lotId}`;
  const total = new Prisma.Decimal(on_hand ?? 0);
  if (!total.greaterThan(input.delta) && !total.greaterThan(bag.size)) return false;

  // 나누기 «전»에 본다 — 남이 집은 양까지 소포장으로 옮기면 원래 LOT 의 집힘이 보유를 넘는다.
  const available = input.balance.available_qty ?? input.balance.on_hand_qty;
  if (new Prisma.Decimal(available).lessThan(input.delta)) {
    throw one(field(FIELD, ERROR_CODE.NEGATIVE_BALANCE, '피킹할 재고가 모자랍니다.'));
  }
  // 조각 배열은 상한 안에서만 만든다 — 소포장이 아주 작으면 배열부터 터무니없이 커진다(출고 분할과 같은 상한).
  const fullBags = input.delta.dividedToIntegerBy(bag.size);
  const count = fullBags.toNumber() + (input.delta.minus(bag.size.times(fullBags)).greaterThan(0) ? 1 : 0);
  if (count > MAX_PIECES_PER_ISSUE) {
    throw one(field(FIELD, ERROR_CODE.RANGE,
      `소포장(${bag.size.toString()})으로 나누면 ${String(MAX_PIECES_PER_ISSUE)}개가 넘습니다. 한 번에 집는 양을 줄여 나눠 집으세요.`));
  }

  await lockLotSplitFamilies(tx, [lot.lot_no]);
  const createdBy = input.appUserId == null ? null : BigInt(input.appUserId);
  const bags: { lotId: bigint; qty: Prisma.Decimal }[] = [];
  for (const qty of bagPieces(input.delta, bag.size)) {
    const child = await splitLotWithin(tx, {
      parentLotId: input.lotId, qty,
      sourceTypeCode: PICKING_SPLIT_SOURCE, sourceId: input.pickingLineId,
      sourceEventTypeCode: PICKING_LINE, sourceEventId: input.pickingLineId,
      occurredAt: input.occurredAt, createdBy,
      packaging: bag.uomId === null ? null : { uomId: bag.uomId, count: 1, qtyPerPackage: qty },
    });
    bags.push({ lotId: child.lotId, qty });
  }

  const row = input.balance;
  const at = {
    warehouseId: Number(row.warehouseId), locationId: Number(row.locationId),
    qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
  };
  const common = {
    itemId: Number(row.itemId), uomId: Number(input.uomId), ownershipTypeCode: row.ownership_type_code,
    ...(row.owner_partner_id === null ? {} : { ownerPartnerId: Number(row.owner_partner_id) }),
  };
  // 피킹 라인에 여러 번 나뉘므로 첫 소포장 LOT 으로 원장 번호를 가른다(되돌림 `-M{소포장}` 과 짝).
  const transactionNo = `${input.pickingOrderNo}-L${String(input.lineNo)}-S${bags[0].lotId.toString()}`;
  const posted = await posting.post(tx, {
    businessDate: input.businessDate,
    occurredAt: input.occurredAt,
    transactionTypeCode: LOT_SPLIT_TRANSACTION,
    transactionNo,
    statusCode: 'POSTED',
    plantId: Number(row.plantId),
    sourceDocumentTypeCode: PICKING_LINE,
    sourceDocumentId: Number(input.pickingLineId),
    idempotencyKey: `${LOT_SPLIT_TRANSACTION}:${transactionNo}`,
    createdBy: input.appUserId,
    lines: bags.flatMap((piece) => [
      { ...common, qty: Number(piece.qty), lotId: Number(input.lotId), from: at },
      { ...common, qty: Number(piece.qty), lotId: Number(piece.lotId), to: at },
    ]),
  });
  if (posted.alreadyPosted) throw new Error(`분할 원장이 이미 있다: ${transactionNo}`);

  await posting.pick(tx, bags.map((piece) => ({
    dimension: {
      legalEntityId: row.legalEntityId, businessUnitId: row.businessUnitId, plantId: row.plantId,
      warehouseId: row.warehouseId, locationId: row.locationId, itemId: row.itemId, lotId: piece.lotId,
      qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
      ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
    },
    delta: piece.qty,
    inventoryReservationId: null,
    field: FIELD,
  })));
  return true;
}
