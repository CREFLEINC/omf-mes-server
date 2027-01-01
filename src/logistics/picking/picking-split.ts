import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LockedBalanceRow } from '../../core/inventory-posting/balance-lock';
import { PICKING_SPLIT_SOURCE, lockLotSplitFamilies, splitLotsWithin } from '../../core/lot';
import { requestUnits } from '../../core/material-issue/package-rounding';
import { CartOwner, CartPiece, RenumberedCarts, cartPieces, loadCarts, openCarts } from './picking-cart';
import { MAX_PIECES_PER_ISSUE, bagOf } from '../goods-issue/issue-split';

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
  /** 대차로 나르는 자재를 실을 자리. 요청 줄이 없는 피킹(출하)은 대차에 싣지 않는다. */
  cartOwner: CartOwner | null;
  /** 이어 싣느라 번호가 바뀐 대차를 여기에 더한다. */
  renumbered: RenumberedCarts;
}

/**
 * 피킹 때 LOT 분할(사용자 결정 2026-12-21 · 2026-12-30) — 늘어난 양을 새 LOT 으로 떼어 같은 위치로 옮기고 거기에 집힘을 건다. 새 라벨을
 * 붙일 번호가 피킹 때 정해져야 작업자가 여러 자재를 집은 뒤 라벨을 한꺼번에 뽑는다.
 * 나누지 않으면 `false` 다 — 호출자가 원래 LOT 에 집힘을 건다. 가용 검사는 호출자가 먼저 한다(`pickShortage`) — 남이 집은 양까지
 * 소포장으로 옮기면 원래 LOT 의 집힘이 보유를 넘는다.
 * - 자재 LOT 만 나눈다. 크기는 `bagOf`(대차 → 소포장)이고, 둘 다 없으면 집은 양 전체가 한 LOT 이다.
 * - LOT 재고를 모두 집는데 LOT 전체가 한 조각 이하면 나눠도 실물이 그대로라 나누지 않는다 — 원래 라벨을 쓴다(출고 분할과 같다).
 * - 대차로 나르는 자재는 덜 찬 대차의 빈자리부터 채운다(`cartPieces` · 사용자 승인 2026-12-31).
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
  const bag = bagOf(lot, (await requestUnits(tx, [lot.item_id], input.businessDate)).get(lot.item_id), input.uomId);
  const [{ on_hand }] = await tx.$queryRaw<{ on_hand: Prisma.Decimal | null }[]>`
    SELECT SUM(on_hand_qty) AS on_hand FROM inventory.inventory_balance WHERE lot_id = ${input.lotId}`;
  const total = new Prisma.Decimal(on_hand ?? 0);
  const size = bag?.size ?? total;
  const owner = bag?.cart === true ? input.cartOwner : null;
  const open = owner === null ? [] : await openCarts(tx, owner);
  const createdBy = input.appUserId == null ? null : BigInt(input.appUserId);
  const load = (pieces: readonly (CartPiece & { lotId: bigint })[]) =>
    owner === null ? undefined : loadCarts(tx, owner, { pickingLineId: input.pickingLineId, loadQty: size, createdBy }, pieces, input.renumbered);
  if (!total.greaterThan(input.delta) && !total.greaterThan(open[0]?.room ?? size)) {
    await load([{ cartId: open[0]?.cartId ?? null, qty: input.delta, lotId: input.lotId }]);
    return false;
  }

  // 조각 배열은 상한 안에서만 만든다 — 소포장이 아주 작으면 배열부터 터무니없이 커진다(출고 분할과 같은 상한).
  const fullBags = input.delta.dividedToIntegerBy(size);
  const count = fullBags.toNumber() + (input.delta.minus(size.times(fullBags)).greaterThan(0) ? 1 : 0) + open.length;
  if (count > MAX_PIECES_PER_ISSUE) {
    throw one(field(FIELD, ERROR_CODE.RANGE,
      `${size.toString()}씩 나누면 ${MAX_PIECES_PER_ISSUE.toLocaleString('en-US')}개가 넘습니다. 한 번에 집는 양을 줄여서 여러 번에 집으세요.`));
  }

  await lockLotSplitFamilies(tx, [lot.lot_no]);
  const planned = cartPieces(input.delta, open, size);
  const pieces = planned.map(({ qty }) => ({
    qty, packaging: bag === null || bag.uomId === null ? null : { uomId: bag.uomId, count: 1, qtyPerPackage: qty },
  }));
  const children = await splitLotsWithin(tx, {
    parentLotId: input.lotId, pieces,
    sourceTypeCode: PICKING_SPLIT_SOURCE, sourceId: input.pickingLineId,
    sourceEventTypeCode: PICKING_LINE, sourceEventId: input.pickingLineId,
    occurredAt: input.occurredAt, createdBy,
  });
  const bags = children.map((child, index) => ({ lotId: child.lotId, qty: pieces[index].qty }));
  await load(children.map((child, index) => ({ ...planned[index], lotId: child.lotId })));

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
