import { Prisma } from '@prisma/client';

/*
 * 「센 순간의 장부」 계산 — 장부 = 지금 재고 − 센 시각 뒤 실물 이동. 이 장부로 낸 차이를 반영하면 재고가 「센 수량 + 센 뒤 실물 이동」이 된다.
 * 센 뒤의 정상 입출고가 차이에 섞이지 않고, 같은 부족분을 이미 고친 다른 조정은 지금 재고에 남아 차이를 줄인다.
 */

/** 장부만 고치는 거래 — 실물은 그대로라 이동으로 치지 않는다. */
const BOOK_ONLY = 'INVENTORY_ADJUSTMENT';

/** 재고 줄 · 원장 줄을 `k` 의 LOT 에 맞추는 두 갈래 — `IS NOT DISTINCT FROM` 은 LOT 색인을 못 타 한 위치가 수천 LOT 이면 거래 제한을 넘는다. */
const SAME_LOT = (alias: 'b' | 'l'): [Prisma.Sql, Prisma.Sql] => {
  const lotId = Prisma.raw(`${alias}.lot_id`);
  return [Prisma.sql`${lotId} = k.lot_id`, Prisma.sql`k.lot_id IS NULL AND ${lotId} IS NULL`];
};

const balancesOf = (sameLot: Prisma.Sql): Prisma.Sql => Prisma.sql`
  SELECT b.on_hand_qty
    FROM inventory.inventory_balance b
   WHERE ${sameLot} AND b.location_id = k.location_id AND b.item_id = k.item_id AND b.uom_id = k.uom_id
     AND b.inventory_status_code <> 'IN_TRANSIT'`;

/** `k`(location_id · item_id · lot_id · uom_id · counted_at)의 지금 재고. */
const STOCK = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT SUM(s.on_hand_qty) AS on_hand_qty
      FROM (${Prisma.join(SAME_LOT('b').map(balancesOf), ' UNION ALL ')}) s
  ) stock ON TRUE`;

/** 원장 줄 하나가 그 위치 재고를 바꾼 양 — 이동 중 재고는 그 위치에 있는 실물이 아니다. */
const lineEffect = (sameLot: Prisma.Sql): Prisma.Sql => Prisma.sql`
  SELECT l.inventory_transaction_id, l.business_date,
         CASE WHEN l.to_location_id = k.location_id AND l.to_inventory_status_code IS DISTINCT FROM 'IN_TRANSIT' THEN l.qty ELSE 0 END
         - CASE WHEN l.from_location_id = k.location_id AND l.from_inventory_status_code IS DISTINCT FROM 'IN_TRANSIT' THEN l.qty ELSE 0 END AS qty
    FROM inventory.inventory_transaction_line l
   WHERE ${sameLot} AND l.item_id = k.item_id AND l.uom_id = k.uom_id
     AND (l.to_location_id = k.location_id OR l.from_location_id = k.location_id)`;

/** `k` 의 센 시각 뒤 실물 이동. 센 뒤에 하고 센 뒤에 취소한 거래는 서로 지워진다. */
const MOVED = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT SUM(e.qty) AS moved_qty
      FROM (${Prisma.join(SAME_LOT('l').map(lineEffect), ' UNION ALL ')}) e
      JOIN inventory.inventory_transaction t
        ON t.inventory_transaction_id = e.inventory_transaction_id AND t.business_date = e.business_date
     WHERE t.occurred_at > k.counted_at AND t.transaction_type_code <> ${BOOK_ONLY}
  ) moved ON TRUE`;

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface CountPoint {
  locationId: number;
  itemId: number;
  lotId?: number | null;
  uomId: number;
  countedAt: string;
}

export interface CountedBookRow {
  location_id: bigint;
  item_id: bigint;
  lot_id: bigint | null;
  uom_id: bigint;
  system_qty: Prisma.Decimal;
}

/** 실사 저장이 줄마다 적을 장부 — 저장이 늦어도 «센 시각»의 장부다. */
export async function booksAtCount(db: Db, points: CountPoint[]): Promise<CountedBookRow[]> {
  if (points.length === 0) return [];
  return db.$queryRaw<CountedBookRow[]>`
    SELECT k.location_id, k.item_id, k.lot_id, k.uom_id,
           COALESCE(stock.on_hand_qty, 0) - COALESCE(moved.moved_qty, 0) AS system_qty
      FROM unnest(${points.map((p) => BigInt(p.locationId))}::bigint[], ${points.map((p) => BigInt(p.itemId))}::bigint[],
                  ${points.map((p) => (p.lotId == null ? null : BigInt(p.lotId)))}::bigint[],
                  ${points.map((p) => BigInt(p.uomId))}::bigint[], ${points.map((p) => p.countedAt)}::timestamptz[])
           AS k(location_id, item_id, lot_id, uom_id, counted_at)
      ${STOCK} ${MOVED}`;
}

interface CountLineBookRow {
  inventory_count_line_id: bigint;
  system_qty: Prisma.Decimal;
  counted_qty: Prisma.Decimal;
  on_hand_qty: Prisma.Decimal;
  moved_qty: Prisma.Decimal;
  item_code: string;
  lot_no: string | null;
}

export interface CountLineBook {
  countLineId: bigint;
  /** 실사 줄에 저장된 장부. */
  saved: Prisma.Decimal;
  /** 다시 계산한 센 순간의 장부. */
  book: Prisma.Decimal;
  counted: Prisma.Decimal;
  /** 센 뒤 실물 이동의 합 — 나가면 음수. */
  moved: Prisma.Decimal;
  label: string;
}

/** 저장된 실사 줄의 장부를 지금 다시 계산한다. */
export async function countLineBooks(db: Db, countLineIds: bigint[]): Promise<Map<bigint, CountLineBook>> {
  if (countLineIds.length === 0) return new Map();
  const rows = await db.$queryRaw<CountLineBookRow[]>`
    SELECT k.inventory_count_line_id, k.system_qty, k.counted_qty, i.item_code, lot.lot_no,
           COALESCE(stock.on_hand_qty, 0) AS on_hand_qty, COALESCE(moved.moved_qty, 0) AS moved_qty
      FROM inventory.inventory_count_line k
      JOIN mdm.item i ON i.item_id = k.item_id
      LEFT JOIN trace.lot lot ON lot.lot_id = k.lot_id
      ${STOCK} ${MOVED}
     WHERE k.inventory_count_line_id = ANY(${countLineIds}::bigint[])`;
  return new Map(rows.map((row) => {
    const book = row.on_hand_qty.minus(row.moved_qty);
    return [row.inventory_count_line_id, {
      countLineId: row.inventory_count_line_id,
      saved: row.system_qty,
      book,
      counted: row.counted_qty,
      moved: row.moved_qty,
      label: row.lot_no === null ? row.item_code : `${row.item_code} · ${row.lot_no}`,
    }];
  }));
}
