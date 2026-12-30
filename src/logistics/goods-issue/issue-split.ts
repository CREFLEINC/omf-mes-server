import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { InventoryPostingService } from '../../core/inventory-posting';
import { GOODS_ISSUE_SPLIT_SOURCE, PICKING_SPLIT_SOURCE, lockLotSplitFamilies, splitLotsWithin } from '../../core/lot';
import { ItemPackage, itemPackages } from '../../core/material-issue/package-rounding';

type Tx = Prisma.TransactionClient;

/** 분할 원장의 거래 유형 — 원천 유형을 `GOODS_ISSUE` 와 갈라야 출고 취소 역전기가 출고 원장 하나만 찾는다(R-3). */
const LOT_SPLIT_TRANSACTION = 'LOT_SPLIT';
const GOODS_ISSUE_LINE_EVENT = 'GOODS_ISSUE_LINE';
const POSTED = 'POSTED';
const ZERO = new Prisma.Decimal(0);
/** 소포장 분할은 자재 LOT 만 — 제품·반제품 LOT 은 봉지 단위로 다루지 않는다. */
const MATERIAL_LOT = 'MATERIAL';
/**
 * 한 번에 나누는 분할 조각(봉지)의 상한 — 출고 때 분할과 피킹 확인 때 분할이 같이 쓴다. 조각마다 LOT·계보·원장 줄이 생겨
 * 끝없이 받으면 트랜잭션 제한 시간을 넘겨 500 으로 끝난다 — 넘으면 400 으로 알려 나눠 하게 한다.
 * 2,000 = 조각 2,000개 분할이 1~2초(2026-12-25 실측)라 제한 15초에 한참 못 미친다. 500 일 때는 LOT 하나가
 * 봉지 800개인 품목을 한 번에 집지 못했다.
 */
export const MAX_PIECES_PER_ISSUE = 2000;

export interface IssueSplitLine {
  goodsIssueLineId: bigint;
  itemId: bigint;
  lotId: bigint;
  issueQty: Prisma.Decimal;
  uomId: bigint;
  sourceLocationId: bigint;
  pickingLineId?: bigint | null;
}

/** 출발 잔액 행에서 되읽는 차원 — 분할 원장 두 줄이 같은 값을 싣는다. */
export interface IssueSplitDimension {
  quality_status_code: string;
  inventory_status_code: string;
  ownership_type_code: string;
  owner_partner_id: bigint | null;
}

export interface IssueSplitInput {
  goodsIssueId: bigint;
  goodsIssueNo: string;
  sourceWarehouseId: bigint;
  plantId: bigint;
  businessDate: string;
  occurredAt: Date;
  lines: IssueSplitLine[];
  /** 라인과 같은 자리 — 잠근 출발 잔액 행. */
  dimensions: IssueSplitDimension[];
}

/** 출고 줄 하나가 실제로 내는 LOT 조각 — 분할하지 않은 줄은 원래 LOT 한 조각이다. */
export interface IssuedPiece {
  lotId: bigint;
  qty: Prisma.Decimal;
}

interface PlannedPiece {
  qty: Prisma.Decimal;
  packaging: { uomId: bigint; count: number; qtyPerPackage: Prisma.Decimal } | null;
}

/**
 * 출고 분할(피처 008 R-1~R-3) — 줄마다 분할 LOT 조각을 만들고, 분할 원장 한 건으로 출발 위치에서 부모 → 조각으로 재고를 옮긴다.
 * 돌려준 «라인 자리 → 조각들» 로 호출자가 출고 원장과 출고 라인을 쓴다.
 *
 * - 자재 LOT 에 소포장(LOT 봉지 → 없으면 품목 마스터 크기)이 있으면 전량·부분 모두 소포장 크기 조각 + 나머지 한 조각으로 나눈다.
 *   라벨이 실물 봉지와 맞아야 해서 LOT 에 적힌 봉지를 먼저 쓴다. 단, LOT 전체가 소포장 하나 이하인 전량 출고는 나눠도
 *   실물이 그대로라 나누지 않는다.
 * - 소포장이 없으면 부분 출고만 출고 수량 그대로 한 조각이다(전량은 나누지 않는다).
 * - 소포장 크기가 10 미만이면 소포장이 없는 것으로 본다 — 작은 소포장마다 라벨을 붙일 수 없다(사용자 결정 2026-12-21 · R5).
 * - 피킹 때 나눈 봉지(`PICKING_SPLIT`)는 그 피킹 라인으로 낼 때 다시 나누지 않는다 — 스캔한 봉지 그대로 나간다(사용자 결정 2026-12-21).
 *   닫힌 피킹에서 선반에 남은 봉지를 다른 라인이 집어 일부만 내면 여느 LOT 처럼 나눈다.
 *
 * ⭐ 출고 원장과 «따로» 둔다 — 한 원장에 넣으면 출고 취소 역전기가 분할 LOT 을 부모로 되돌려 합친다(FR-015).
 * ⭐ 전량 판정은 LOT 의 모든 창고·위치 재고 합 = 이 출고의 그 LOT 줄 합이다. picked 소진은 부모 행에서 이미 끝났다.
 */
export async function splitIssueLines(
  tx: Tx,
  posting: InventoryPostingService,
  input: IssueSplitInput,
  appUserId: number | undefined,
): Promise<Map<number, IssuedPiece[]>> {
  const plans = await planPieces(tx, input);
  const splits = new Map<number, IssuedPiece[]>();
  if (plans.size === 0) return splits;

  const parents = await tx.lot.findMany({
    where: { lot_id: { in: [...new Set([...plans.keys()].map((index) => input.lines[index].lotId))] } },
    select: { lot_no: true },
  });
  // 줄마다 잡기 전에 한꺼번에 정렬해 잡는다 — 두 출고가 가족 둘을 반대 순서로 잡는 교착을 막는다.
  await lockLotSplitFamilies(tx, parents.map((lot) => lot.lot_no));
  const createdBy = appUserId == null ? null : BigInt(appUserId);
  for (const [index, pieces] of plans) {
    const line = input.lines[index];
    const children = await splitLotsWithin(tx, {
      parentLotId: line.lotId,
      pieces,
      sourceTypeCode: GOODS_ISSUE_SPLIT_SOURCE,
      sourceId: line.goodsIssueLineId,
      sourceEventTypeCode: GOODS_ISSUE_LINE_EVENT,
      sourceEventId: line.goodsIssueLineId,
      occurredAt: input.occurredAt,
      createdBy,
    });
    splits.set(index, children.map((child, at) => ({ lotId: child.lotId, qty: pieces[at].qty })));
  }

  const posted = await posting.post(tx, {
    businessDate: input.businessDate,
    occurredAt: input.occurredAt,
    transactionTypeCode: LOT_SPLIT_TRANSACTION,
    transactionNo: `${input.goodsIssueNo}-S`,
    statusCode: POSTED,
    plantId: Number(input.plantId),
    sourceDocumentTypeCode: GOODS_ISSUE_SPLIT_SOURCE,
    sourceDocumentId: Number(input.goodsIssueId),
    idempotencyKey: `${LOT_SPLIT_TRANSACTION}:${input.goodsIssueNo}`,
    createdBy: appUserId,
    lines: [...splits].flatMap(([index, pieces]) => {
      const line = input.lines[index];
      const dimension = input.dimensions[index];
      const at = {
        warehouseId: Number(input.sourceWarehouseId),
        locationId: Number(line.sourceLocationId),
        qualityStatusCode: dimension.quality_status_code,
        inventoryStatusCode: dimension.inventory_status_code,
      };
      const common = {
        itemId: Number(line.itemId),
        uomId: Number(line.uomId),
        ownershipTypeCode: dimension.ownership_type_code,
        ...(dimension.owner_partner_id === null ? {} : { ownerPartnerId: Number(dimension.owner_partner_id) }),
      };
      return pieces.flatMap((piece) => [
        { ...common, qty: Number(piece.qty), lotId: Number(line.lotId), from: at },
        { ...common, qty: Number(piece.qty), lotId: Number(piece.lotId), to: at },
      ]);
    }),
  });
  if (posted.alreadyPosted) {
    throw new Error(`분할 원장이 이미 있다 — 상태 잠금을 지나쳤다: ${input.goodsIssueNo}`);
  }
  return splits;
}

/** 줄 자리 → 만들 조각. 나누지 않는 줄은 빠진다. */
export async function planPieces(tx: Tx, input: IssueSplitInput): Promise<Map<number, PlannedPiece[]>> {
  const { lines } = input;
  const issued = new Map<bigint, Prisma.Decimal>();
  for (const line of lines) issued.set(line.lotId, (issued.get(line.lotId) ?? ZERO).plus(line.issueQty));
  const lotIds = [...issued.keys()];
  const [stock, lots, masters] = await Promise.all([
    tx.$queryRaw<{ lot_id: bigint; on_hand: Prisma.Decimal }[]>`
      SELECT lot_id, SUM(on_hand_qty) AS on_hand
        FROM inventory.inventory_balance
       WHERE lot_id = ANY(${lotIds}::bigint[])
       GROUP BY lot_id`,
    tx.lot.findMany({
      where: { lot_id: { in: lotIds } },
      select: { lot_id: true, lot_type_code: true, source_type_code: true, source_id: true, uom_id: true, package_uom_id: true, qty_per_package: true },
    }),
    itemPackages(tx, lines.map((line) => line.itemId), input.businessDate),
  ]);
  const onHand = new Map(stock.map((row) => [row.lot_id, new Prisma.Decimal(row.on_hand)]));
  const lotOf = new Map(lots.map((lot) => [lot.lot_id, lot]));

  const plans = new Map<number, PlannedPiece[]>();
  let pieceCount = 0;
  for (const [index, line] of lines.entries()) {
    const total = onHand.get(line.lotId) ?? ZERO;
    const full = !total.greaterThan(issued.get(line.lotId) ?? ZERO);
    const lot = lotOf.get(line.lotId);
    if (lot?.source_type_code === PICKING_SPLIT_SOURCE && lot.source_id === line.pickingLineId) continue;
    const found = bagOf(lot, masters.get(line.itemId), line.uomId);
    const bag = found?.size ?? null;
    const bagUomId = found?.uomId ?? null;

    if (bag === null) {
      if (!full) plans.set(index, [{ qty: line.issueQty, packaging: null }]);
      continue;
    }
    if (full && !total.greaterThan(bag)) continue;
    // 조각 배열은 상한 안에서만 만든다 — 봉지가 아주 작으면 배열부터 터무니없이 커진다.
    const fullBags = line.issueQty.dividedToIntegerBy(bag);
    pieceCount += fullBags.toNumber() + (line.issueQty.minus(bag.times(fullBags)).greaterThan(0) ? 1 : 0);
    if (pieceCount > MAX_PIECES_PER_ISSUE) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field(
          `lines[${index}].issueQty`,
          ERROR_CODE.RANGE,
          `소포장(${bag.toString()}) 단위로 나누면 이 출고의 LOT 이 ${MAX_PIECES_PER_ISSUE.toLocaleString('en-US')}개를 넘습니다. 품목의 LOT 기본 크기·패키징 수량을 확인하거나 나눠서 출고하세요.`,
        ),
      ]);
    }
    plans.set(index, bagPieces(line.issueQty, bag).map((qty) => ({
      qty,
      packaging: bagUomId === null ? null : { uomId: bagUomId, count: 1, qtyPerPackage: qty },
    })));
  }
  return plans;
}

export interface BagLot {
  lot_type_code: string;
  uom_id: bigint;
  package_uom_id: bigint | null;
  qty_per_package: Prisma.Decimal | null;
}

/**
 * 이보다 작은 소포장은 없는 것으로 본다(사용자 결정 2026-12-21) — 소포장이 작고 자주 많이 나가는 품목(나사·커버 등)은
 * 소포장마다 라벨을 붙일 수 없다. 이런 품목은 피킹 때 나누지 않고, 출고 때 낸 양을 한 LOT 으로 뗀다.
 */
const MIN_BAG_SIZE = 10;

export interface Bag { size: Prisma.Decimal; uomId: bigint | null }

/** 소포장 크기와 그 단위 — 자재 LOT 만. LOT 에 적힌 봉지를 먼저 쓰고(라벨이 실물 봉지와 맞아야 한다), 없으면 품목 기본 크기. */
export function packageOf(lot: BagLot | undefined, master: ItemPackage | undefined, uomId: bigint): Bag | null {
  if (lot?.lot_type_code !== MATERIAL_LOT) return null;
  const fromLot = lot.uom_id === uomId && lot.qty_per_package != null && lot.qty_per_package.greaterThan(0);
  const size = fromLot ? (lot.qty_per_package as Prisma.Decimal) : master?.stockUomId === uomId ? master.size : null;
  return size === null ? null : { size, uomId: fromLot ? lot.package_uom_id : (master?.packageUomId ?? null) };
}

/** 나눌 소포장. */
export function bagOf(lot: BagLot | undefined, master: ItemPackage | undefined, uomId: bigint): Bag | null {
  const bag = packageOf(lot, master, uomId);
  return bag === null || bag.size.lessThan(MIN_BAG_SIZE) ? null : bag;
}

/** 소포장 크기 조각들 + 나머지 한 조각(소포장보다 작다). */
export function bagPieces(qty: Prisma.Decimal, bag: Prisma.Decimal): Prisma.Decimal[] {
  const full = qty.dividedToIntegerBy(bag).toNumber();
  const pieces = Array.from({ length: full }, () => bag);
  const rest = qty.minus(bag.times(full));
  return rest.greaterThan(0) ? [...pieces, rest] : pieces;
}
