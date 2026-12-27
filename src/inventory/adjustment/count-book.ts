import { Prisma } from '@prisma/client';

import {
  CLOSE_FILL_TRANSACTION,
  CLOSE_LOT_RETURN_TRANSACTION,
} from '../../production/work-order/close-adjustment/close-adjustment.constants';
import { STOCK_DIRECT_REGISTRATION } from '../direct-registration/stock-direct-registration-rules';

/*
 * 「센 순간의 장부」 계산 — 장부 = 지금 재고 − 센 시각 뒤 실물 이동. 이 장부로 낸 차이를 반영하면 재고가 「센 수량 + 센 뒤 실물 이동」이 된다.
 * 센 뒤의 정상 입출고가 차이에 섞이지 않고, 같은 부족분을 이미 고친 다른 조정은 지금 재고에 남아 차이를 줄인다.
 */

/** 장부만 고치는 거래 — 실물은 그대로라 이동으로 치지 않는다. */
const BOOK_ONLY = 'INVENTORY_ADJUSTMENT';
/** 원장만으로는 실물이 «그때» 움직였는지 알 수 없는 거래 — 앞서 나갔거나 들어온 실물을 뒤늦게 장부에 적는 길이다. */
const UNCLEAR = [CLOSE_FILL_TRANSACTION, CLOSE_LOT_RETURN_TRANSACTION, STOCK_DIRECT_REGISTRATION];

/** 재고 줄 · 원장 줄을 `k` 의 LOT 에 맞추는 두 갈래 — `IS NOT DISTINCT FROM` 은 LOT 색인을 못 타 한 위치가 수천 LOT 이면 거래 제한을 넘는다. */
const SAME_LOT = (alias: 'b' | 'l'): [Prisma.Sql, Prisma.Sql] => {
  const lotId = Prisma.raw(`${alias}.lot_id`);
  return [Prisma.sql`${lotId} = k.lot_id`, Prisma.sql`k.lot_id IS NULL AND ${lotId} IS NULL`];
};

const balancesOf = (sameLot: Prisma.Sql): Prisma.Sql => Prisma.sql`
  SELECT b.on_hand_qty, b.picked_qty
    FROM inventory.inventory_balance b
   WHERE ${sameLot} AND b.location_id = k.location_id AND b.item_id = k.item_id AND b.uom_id = k.uom_id
     AND b.inventory_status_code <> 'IN_TRANSIT'`;

/** `k`(location_id · item_id · lot_id · uom_id · counted_at)의 지금 재고와 피킹만 된 수량. */
const STOCK = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT SUM(s.on_hand_qty) AS on_hand_qty, SUM(s.picked_qty) AS picked_qty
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

/**
 * `k` 의 센 시각 뒤 이동. 센 뒤에 하고 센 뒤에 취소한 거래는 원거래와 한 묶음(`root`)으로 0 이 되어 빠진다.
 * 세기 «전» 거래를 센 뒤 취소하면 실물이 돌아온 것인지 처음부터 나가지 않은 것인지 알 수 없다(`unclear`).
 */
const MOVED = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT SUM(r.qty) FILTER (WHERE NOT r.unclear) AS moved_qty,
           -SUM(r.qty) FILTER (WHERE NOT r.unclear AND r.qty < 0) AS out_qty,
           SUM(r.qty) FILTER (WHERE NOT r.unclear AND r.qty > 0) AS in_qty,
           BOOL_OR(r.unclear) AS unclear
      FROM (
        SELECT COALESCE(t.reversal_of_transaction_id, t.inventory_transaction_id) AS root,
               SUM(e.qty) AS qty,
               BOOL_OR(t.transaction_type_code = ANY(${UNCLEAR}::text[]) OR COALESCE(o.occurred_at <= k.counted_at, FALSE)) AS unclear
          FROM (${Prisma.join(SAME_LOT('l').map(lineEffect), ' UNION ALL ')}) e
          JOIN inventory.inventory_transaction t
            ON t.inventory_transaction_id = e.inventory_transaction_id AND t.business_date = e.business_date
          LEFT JOIN inventory.inventory_transaction o
            ON o.inventory_transaction_id = t.reversal_of_transaction_id AND o.business_date = t.reversal_of_business_date
         WHERE t.occurred_at > k.counted_at AND t.transaction_type_code <> ${BOOK_ONLY}
         GROUP BY 1
        HAVING SUM(e.qty) <> 0
      ) r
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
  picked_qty: Prisma.Decimal;
  moved_qty: Prisma.Decimal;
  out_qty: Prisma.Decimal;
  in_qty: Prisma.Decimal;
  unclear: boolean;
  item_code: string;
  lot_no: string | null;
}

/**
 * 다시 세어야 하는 까닭 — `UNCLEAR` 실물이 움직였는지 모르는 기록이 있다 · `LATE_OUT`/`LATE_IN` 셀 때 이미 나간(들어온) 실물을
 * 뒤늦게 전산 처리했을 수 있다. 피킹은 재고를 줄이지 않고 출고 확정이 줄이므로 `LATE_OUT` 은 평소 순서에서도 생긴다.
 */
export type CountDoubt = 'UNCLEAR' | 'LATE_OUT' | 'LATE_IN';

export interface CountLineBook {
  countLineId: bigint;
  /** 실사 줄에 저장된 장부. */
  saved: Prisma.Decimal;
  /** 다시 계산한 센 순간의 장부. */
  book: Prisma.Decimal;
  counted: Prisma.Decimal;
  /** 센 뒤 실물 이동의 합 — 나가면 음수. */
  moved: Prisma.Decimal;
  /** 피킹만 하고 출고 확정하지 않은 수량. */
  picked: Prisma.Decimal;
  doubt: CountDoubt | null;
  label: string;
}

/** 저장된 실사 줄의 장부를 지금 다시 계산한다. */
export async function countLineBooks(db: Db, countLineIds: bigint[]): Promise<Map<bigint, CountLineBook>> {
  if (countLineIds.length === 0) return new Map();
  const rows = await db.$queryRaw<CountLineBookRow[]>`
    SELECT k.inventory_count_line_id, k.system_qty, k.counted_qty, i.item_code, lot.lot_no,
           COALESCE(stock.on_hand_qty, 0) AS on_hand_qty, COALESCE(stock.picked_qty, 0) AS picked_qty,
           COALESCE(moved.moved_qty, 0) AS moved_qty, COALESCE(moved.out_qty, 0) AS out_qty,
           COALESCE(moved.in_qty, 0) AS in_qty, COALESCE(moved.unclear, FALSE) AS unclear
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
      picked: row.picked_qty,
      doubt: doubtOf(row, row.counted_qty.minus(book)),
      label: row.lot_no === null ? row.item_code : `${row.item_code} · ${row.lot_no}`,
    }];
  }));
}

function doubtOf(row: CountLineBookRow, variance: Prisma.Decimal): CountDoubt | null {
  if (row.unclear) return 'UNCLEAR';
  if (row.out_qty.gt(0) && variance.negated().gte(row.out_qty)) return 'LATE_OUT';
  if (row.in_qty.gt(0) && variance.gte(row.in_qty)) return 'LATE_IN';
  return null;
}
