import { Prisma } from '@prisma/client';

import { PICKING_SPLIT_SOURCE } from '../../core/lot';
import type { components } from '../../contracts/logistics';
import { ISSUED_OUT } from '../../core/material-issue/issued-out';
import { CART_PRINTABLE, CART_PRINTED, CART_QTY } from '../../core/material-issue/picking-cart';

type Db = Prisma.TransactionClient;

const ZERO = new Prisma.Decimal(0);
const NO_CARTS: ReadonlyMap<bigint, PickedLotCart> = new Map();
const VOIDED = 'VOIDED';
const IN_TRANSIT = 'IN_TRANSIT';

/** 계약 `PickedLot` — 피킹 라인이 집은 LOT 하나(사용자 결정 2026-12-21 · 클라이언트 요청 R3). */
export interface PickedLotView {
  lotId: number;
  lotNo: string;
  qty: number;
  issuedQty: number;
  splitFromLot: { lotId: number; lotNo: string } | null;
  locationId: number;
  locationCode: string;
  locationAliasName: string | null;
  /** 이 LOT 이 실린 대차. 대차로 나르는 자재가 아니면 null. */
  cart: PickedLotCart | null;
}

type PickedLotCart = components['schemas']['PickedLotCart'];

export interface PickedLotsLine {
  picking_line_id: bigint;
  lot_id: bigint;
  location_id: bigint;
  picked_qty: Prisma.Decimal;
  lot: { lot_no: string };
  location: { location_code: string; alias_name: string | null };
}

export interface PickBagRow {
  lot_id: bigint;
  lot_no: string;
  initial_qty: Prisma.Decimal;
  parent_lot: { lot_id: bigint; lot_no: string } | null;
}

/**
 * 라인이 집은 LOT 들 — 피킹 때 나눈 소포장마다 한 줄, 소포장 밖에서 집힌 양(집은 양 − 소포장 합)이 있으면 라인 LOT 한 줄.
 * 출고 양은 LOT 마다 센다(`issued` = 이 라인의 LOT → 나간 양). 출고 때 나뉜 조각(`GOODS_ISSUE_SPLIT`)은 라인 LOT 줄에 든다.
 * 소포장은 피킹 라인 위치에서 나뉘어 그 자리에 있다 — 위치는 라인 위치다.
 */
export function pickedLots(line: PickedLotsLine, bags: readonly PickBagRow[], issued: ReadonlyMap<bigint, Prisma.Decimal>, carts: ReadonlyMap<bigint, PickedLotCart> = NO_CARTS): PickedLotView[] {
  const at = { locationId: Number(line.location_id), locationCode: line.location.location_code, locationAliasName: line.location.alias_name };
  const issuedOf = (lotId: bigint): Prisma.Decimal => issued.get(lotId) ?? ZERO;
  const sum = (values: Prisma.Decimal[]): Prisma.Decimal => values.reduce((total, value) => total.plus(value), ZERO);
  const outsideBags = line.picked_qty.minus(sum(bags.map((bag) => bag.initial_qty)));
  const views: PickedLotView[] = [];
  if (outsideBags.greaterThan(0)) {
    const bagIssued = sum(bags.map((bag) => issuedOf(bag.lot_id)));
    views.push({
      lotId: Number(line.lot_id), lotNo: line.lot.lot_no, qty: Number(outsideBags),
      issuedQty: Number(sum([...issued.values()]).minus(bagIssued)), splitFromLot: null, ...at,
      cart: carts.get(line.lot_id) ?? null,
    });
  }
  for (const bag of bags) {
    views.push({
      lotId: Number(bag.lot_id), lotNo: bag.lot_no, qty: Number(bag.initial_qty), issuedQty: Number(issuedOf(bag.lot_id)),
      splitFromLot: bag.parent_lot === null ? null : { lotId: Number(bag.parent_lot.lot_id), lotNo: bag.parent_lot.lot_no },
      ...at,
      cart: carts.get(bag.lot_id) ?? null,
    });
  }
  return views;
}

export interface PickedLotsOfLine {
  pickedLots: PickedLotView[];
  /** 라인 LOT 이 라인 위치에 남긴 양 — 보유 − 집힘. 받기 전 이동 중 재고는 선반에 없다. */
  lotRemainingQty: number;
  /** 라인의 출고 양(전 LOT) — 계약 `PickingLine.issuedQty`. */
  issuedQty: number;
}

/** 라인마다 집은 LOT · 상자에 남은 양 · 출고 양. 되돌린(폐번) 소포장은 뺀다. */
export async function pickedLotsByLine(db: Db, lines: readonly PickedLotsLine[]): Promise<Map<bigint, PickedLotsOfLine>> {
  const result = new Map<bigint, PickedLotsOfLine>();
  if (lines.length === 0) return result;
  const lineIds = lines.map((line) => line.picking_line_id);
  const [bags, issued, stock, carts] = await Promise.all([
    db.lot.findMany({
      where: {
        source_type_code: PICKING_SPLIT_SOURCE, source_id: { in: lineIds },
        OR: [{ lifecycle_status_code: null }, { lifecycle_status_code: { not: VOIDED } }],
      },
      select: { lot_id: true, lot_no: true, initial_qty: true, source_id: true, parent_lot: { select: { lot_id: true, lot_no: true } } },
      orderBy: { lot_id: 'asc' },
    }),
    db.goods_issue_line.groupBy({
      by: ['picking_line_id', 'lot_id'],
      where: { picking_line_id: { in: lineIds }, ...ISSUED_OUT },
      _sum: { issue_qty: true },
    }),
    db.inventory_balance.groupBy({
      by: ['lot_id', 'location_id'],
      where: { OR: lines.map((line) => ({ lot_id: line.lot_id, location_id: line.location_id })), inventory_status_code: { not: IN_TRANSIT } },
      _sum: { on_hand_qty: true, picked_qty: true },
    }),
    cartsOfLines(db, lineIds),
  ]);
  for (const line of lines) {
    const own = new Map(issued.filter((row) => row.picking_line_id === line.picking_line_id)
      .map((row) => [row.lot_id, row._sum.issue_qty ?? ZERO]));
    const shelf = stock.find((row) => row.lot_id === line.lot_id && row.location_id === line.location_id);
    result.set(line.picking_line_id, {
      pickedLots: pickedLots(line, bags.filter((bag) => bag.source_id === line.picking_line_id), own, carts.get(line.picking_line_id)),
      lotRemainingQty: Number((shelf?._sum.on_hand_qty ?? ZERO).minus(shelf?._sum.picked_qty ?? ZERO)),
      issuedQty: Number([...own.values()].reduce((total, value) => total.plus(value), ZERO)),
    });
  }
  return result;
}

/** 라인 → LOT → 실린 대차. 못 쓰게 된 대차는 실은 LOT 이 없어 나오지 않는다. */
async function cartsOfLines(db: Db, lineIds: readonly bigint[]): Promise<Map<bigint, Map<bigint, PickedLotCart>>> {
  const loaded = await db.picking_cart_lot.findMany({
    where: { picking_line_id: { in: [...lineIds] } }, select: { picking_line_id: true, lot_id: true, picking_cart_id: true },
  });
  const result = new Map<bigint, Map<bigint, PickedLotCart>>();
  // 대차로 나르지 않는 지시서(대부분)는 여기서 끝난다.
  if (loaded.length === 0) return result;
  const rows = await db.$queryRaw<{ picking_cart_id: bigint; cart_no: number; qty: Prisma.Decimal; cart_load_qty: Prisma.Decimal; closed: boolean; printable: boolean; printed: boolean }[]>`
    SELECT c.picking_cart_id, c.cart_no, ${CART_QTY} AS qty, c.cart_load_qty, c.closed_at IS NOT NULL AS closed, ${CART_PRINTABLE} AS printable, ${CART_PRINTED} AS printed
      FROM logistics.picking_cart c WHERE c.picking_cart_id = ANY(${[...new Set(loaded.map((row) => row.picking_cart_id))]}::bigint[])`;
  const cartOf = new Map(rows.map((row) => [row.picking_cart_id, {
    pickingCartId: Number(row.picking_cart_id), cartNo: row.cart_no, qty: Number(row.qty), cartLoadQty: Number(row.cart_load_qty),
    closed: row.closed, printable: row.printable, labelPrinted: row.printed,
  }]));
  for (const row of loaded) {
    const own = result.get(row.picking_line_id) ?? new Map<bigint, PickedLotCart>();
    result.set(row.picking_line_id, own.set(row.lot_id, cartOf.get(row.picking_cart_id) as PickedLotCart));
  }
  return result;
}
