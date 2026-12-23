import { Prisma } from '@prisma/client';

import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { PICKABLE_BALANCE } from '../../core/picking';
import { remainingQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { IssuedLotFacts, loadIssuedLots } from '../work-order/issued-lots';
import { isUnusedBag } from './bag-takeover';
import { MATERIAL_LOT_TYPE } from './input-judgment';

/**
 * 투입 선입선출 안내(사용자 결정 2026-12-23) — 봉지가 아니라 입하 LOT 묶음으로 본다. 막지 않고 알리기만 한다.
 * 세는 재고는 이 W/O 가 가진 안 쓴 봉지와 같은 공장 생산 창고의 정상 · 가용 재고다.
 */
type Db = Prisma.TransactionClient;
const FEFO = 'FEFO';

/** 계약 `InboundGroupRow` — 품목마다 먼저 쓸 순서다. */
export interface InboundGroupRow {
  itemId: number;
  /** 입하 LOT 의 입하일. 직접 등록한 재고는 처음 등록한 LOT 의 등록일(공장 현지). */
  receivedDate: string;
  inboundLotNo?: string;
  /** 유효기한 관리 품목만. */
  expiryDate?: string;
  remainingQty: number;
  uomCode: string;
  lotCount: number;
}

/** 계약 `EarlierStock` — 스캔한 봉지보다 먼저 쓸 묶음. */
export type EarlierStock = Pick<InboundGroupRow, 'receivedDate' | 'inboundLotNo' | 'expiryDate' | 'remainingQty' | 'uomCode'>;

interface Origin { itemId: bigint; uomCode: string; receivedDate: string; inboundLotNo: string | null; expiryDate: string | null }

/** LOT 마다 묶음 — 분할 LOT 은 조상을 따라 올라가 처음 만나는 입하 LOT, 없으면 맨 위 LOT 의 등록일이다. */
async function originsOf(db: Db, lotIds: readonly bigint[]): Promise<Map<bigint, Origin>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<(Record<'received_date' | 'uom_code', string> & {
    lot_id: bigint; item_id: bigint; inbound_lot_no: string | null; expiry_date: string | null;
  })[]>`
    WITH RECURSIVE up(base_id, parent_lot_id, inbound_lot_id, created_at, depth) AS (
      SELECT lot_id, parent_lot_id, inbound_lot_id, created_at, 0 FROM trace.lot WHERE lot_id = ANY(${[...lotIds]}::bigint[])
      UNION ALL
      SELECT up.base_id, p.parent_lot_id, p.inbound_lot_id, p.created_at, up.depth + 1 FROM up JOIN trace.lot p ON p.lot_id = up.parent_lot_id
       WHERE up.inbound_lot_id IS NULL AND up.depth < 64
    ), top AS (SELECT DISTINCT ON (base_id) base_id, inbound_lot_id, created_at FROM up ORDER BY base_id, depth DESC)
    SELECT l.lot_id, l.item_id, u.uom_code, il.inbound_lot_no,
           COALESCE(il.receiving_date, (top.created_at AT TIME ZONE p.timezone_code)::date)::text AS received_date,
           CASE WHEN i.fifo_policy_code = ${FEFO} THEN l.expiry_date::text END AS expiry_date
      FROM top JOIN trace.lot l ON l.lot_id = top.base_id
      JOIN mdm.item i ON i.item_id = l.item_id JOIN mdm.uom u ON u.uom_id = l.uom_id JOIN mdm.plant p ON p.plant_id = l.plant_id
      LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = top.inbound_lot_id`;
  return new Map(rows.map((row) => [row.lot_id, {
    itemId: row.item_id, uomCode: row.uom_code, receivedDate: row.received_date, inboundLotNo: row.inbound_lot_no, expiryDate: row.expiry_date,
  }]));
}

/** 먼저 쓸 순서 — 유효기한(없으면 뒤), 입하일. 같으면 0 이고, 어느 쪽을 먼저 써도 된다. */
function compare(a: Pick<Origin, 'expiryDate' | 'receivedDate'>, b: Pick<Origin, 'expiryDate' | 'receivedDate'>): number {
  const key = (row: typeof a) => `${row.expiryDate ?? '9999-12-31'}|${row.receivedDate}`;
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

export async function inboundGroups(db: Db, issued: IssuedLotFacts, itemIds: readonly bigint[]): Promise<InboundGroupRow[]> {
  const items = [...new Set(itemIds)];
  if (items.length === 0) return [];
  const { production_plan: plan } = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: issued.workOrderId }, select: { production_plan: { select: { production_order: { select: { plant_id: true } } } } },
  });
  const qtyOf = new Map<bigint, Prisma.Decimal>();
  const add = (lotId: bigint, qty: Prisma.Decimal) => qtyOf.set(lotId, (qtyOf.get(lotId) ?? new Prisma.Decimal(0)).plus(qty));
  for (const lot of issued.lots) if (items.includes(lot.itemId) && isUnusedBag(lot)) add(lot.lotId, remainingQty(lot.tally));
  if (plan !== null) {
    const stock = await db.inventory_balance.findMany({
      where: {
        // 창고에 있는 반제품 생산 LOT 은 투입이 거절한다 — 투입할 수 있는 자재 LOT 만 센다.
        ...PICKABLE_BALANCE, item_id: { in: items }, lot: { lot_type_code: MATERIAL_LOT_TYPE },
        warehouse: { warehouse_type_code: PRODUCTION_WAREHOUSE, is_active: true, plant_id: plan.production_order.plant_id },
      },
      select: { lot_id: true, available_qty: true },
    });
    for (const row of stock) if (row.lot_id !== null && row.available_qty !== null) add(row.lot_id, row.available_qty);
  }
  const origins = await originsOf(db, [...qtyOf.keys()]);
  const groups = new Map<string, Origin & { qty: Prisma.Decimal; lotCount: number }>();
  for (const [lotId, qty] of qtyOf) {
    const origin = origins.get(lotId) as Origin;
    const key = [origin.itemId, origin.receivedDate, origin.inboundLotNo ?? '', origin.expiryDate ?? '', origin.uomCode].join('|');
    const group = groups.get(key) ?? { ...origin, qty: new Prisma.Decimal(0), lotCount: 0 };
    groups.set(key, { ...group, qty: group.qty.plus(qty), lotCount: group.lotCount + 1 });
  }
  return [...groups.values()]
    .sort((a, b) => items.indexOf(a.itemId) - items.indexOf(b.itemId) || compare(a, b) || ((a.inboundLotNo ?? '') < (b.inboundLotNo ?? '') ? -1 : 1))
    .map((group) => ({
      itemId: Number(group.itemId), receivedDate: group.receivedDate, ...(group.inboundLotNo === null ? {} : { inboundLotNo: group.inboundLotNo }),
      ...(group.expiryDate === null ? {} : { expiryDate: group.expiryDate }), remainingQty: group.qty.toNumber(), uomCode: group.uomCode, lotCount: group.lotCount,
    }));
}

/** 스캔한 봉지의 묶음보다 먼저 쓸 묶음이 남아 있으면 그중 가장 이른 것. */
export async function earlierStockOf(db: Db, workOrderId: bigint, lot: { lot_id: bigint; item_id: bigint }): Promise<EarlierStock | null> {
  const scanned = (await originsOf(db, [lot.lot_id])).get(lot.lot_id) as Origin;
  const [first] = await inboundGroups(db, await loadIssuedLots(db, workOrderId), [lot.item_id]);
  if (first === undefined || compare({ expiryDate: first.expiryDate ?? null, receivedDate: first.receivedDate }, scanned) >= 0) return null;
  const { itemId: _itemId, lotCount: _lotCount, ...earlier } = first;
  return earlier;
}
