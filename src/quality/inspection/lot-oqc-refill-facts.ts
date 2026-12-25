import { Prisma } from '@prisma/client';

import { PRODUCTION_LOT_TYPE, erpProductOrders, productionRootOf } from '../../core/lot';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { lastLotOqcSql } from './lot-oqc-judgment';
import type { LotOqcLocation } from './lot-oqc-removal-facts';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'work_order'>;

/** 이 LOT 에서 제품을 가져올 수 없는 이유(계약 `LotOqcRefillCandidate.blockedCode`). */
export type LotOqcRefillBlockedCode =
  | 'SAME_LOT' | 'NOT_PRODUCTION_LOT' | 'DIFFERENT_ITEM' | 'OQC_NOT_ACCEPTED' | 'LOT_NOT_NORMAL' | 'LOT_ON_HOLD'
  | 'LOT_RESERVED' | 'IN_TRANSIT' | 'NO_STOCK' | 'WAREHOUSE_NOT_ALLOWED';

/** 판정하는 LOT 과 불량을 뺄 자리. */
export interface RefillTarget {
  plantId: bigint;
  lotId: bigint;
  itemId: bigint;
  location: Pick<LotOqcLocation, 'locationId' | 'warehouseId'>;
}

export interface RefillSource {
  lotId: bigint;
  lotNo: string;
  workOrderId: bigint | null;
  sameWorkOrder: boolean;
  producedAt: Date | null;
  /** 가져올 수 있는 자리만 — 위치코드 순. 막힌 LOT 이면 비어 있다. */
  locations: LotOqcLocation[];
  blocked: LotOqcRefillBlockedCode | null;
}

interface LotRow {
  lot_id: bigint; lot_no: string; lot_type_code: string; item_id: bigint; status_code: string; judgment: string | null; on_hold: boolean;
}
type StockRow = LotOqcLocation & { lotId: bigint; warehouseTypeCode: string; onHandQty: Prisma.Decimal; movingQty: Prisma.Decimal };

/**
 * 제품을 가져올 LOT 의 사실 — 조회와 판정 저장이 같은 것을 읽는다. `where` 가 `AVAILABLE` 이면 그 품목의 재고가 있는 정상 LOT 을 훑고,
 * 아니면 준 LOT 만 본다(그 공장 것만 돌아온다).
 * ⭐ ERP 가 뺄 자리와 같은 창고로 보는 자리에서만 가져온다(사용자 결정 2026-12-25) — ERP 는 LOT 을 몰라, 다른 창고의 제품으로 채우면
 *    두 시스템의 창고 재고가 갈린다.
 */
export async function lotOqcRefillSources(
  db: Db, target: RefillTarget, where: 'AVAILABLE' | { lotIds: readonly bigint[] } | { lotNo: string },
): Promise<RefillSource[]> {
  const picked = where === 'AVAILABLE'
    ? Prisma.sql`l.item_id = ${target.itemId} AND l.status_code = 'NORMAL' AND l.lot_type_code = ${PRODUCTION_LOT_TYPE}
        AND EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id AND b.available_qty > 0)`
    : 'lotNo' in where ? Prisma.sql`l.lot_no = ${where.lotNo}` : Prisma.sql`l.lot_id = ANY(${[...where.lotIds]}::bigint[])`;
  const lots = await db.$queryRaw<LotRow[]>`
    SELECT l.lot_id, l.lot_no, l.lot_type_code, l.item_id, l.status_code,
           (SELECT j.judgment_code FROM ${Prisma.raw(lastLotOqcSql('l.lot_id'))} j) AS judgment,
           EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.released_at IS NULL) AS on_hold
      FROM trace.lot l WHERE l.plant_id = ${target.plantId} AND ${picked}`;
  if (lots.length === 0) return [];
  const ids = lots.map((lot) => lot.lot_id);
  const [stocks, roots, erpWarehouseOf] = await Promise.all([
    stocksOf(db, target.plantId, ids), productionRootOf(db, [target.lotId, ...ids]), erpWarehouses(db, [target.lotId, ...ids]),
  ]);
  const producedAt = await producedAtOf(db, [...roots.values()].flatMap((root) => (root === null ? [] : [root.rootLotId])));
  const [home] = await db.$queryRaw<{ code: string; type: string }[]>`
    SELECT warehouse_code AS code, warehouse_type_code AS type FROM mdm.warehouse WHERE warehouse_id = ${target.location.warehouseId}`;
  const homeWarehouse = erpWarehouseOf(target.lotId, home.code, home.type);
  return lots.map((lot) => {
    const mine = stocks.filter((row) => row.lotId === lot.lot_id);
    const allowed = mine.filter((row) => row.availableQty.gt(0) && erpWarehouseOf(lot.lot_id, row.warehouseCode, row.warehouseTypeCode) === homeWarehouse);
    const blocked = refillBlocked(target, lot, mine, allowed.length > 0);
    const root = roots.get(lot.lot_id) ?? null;
    return {
      lotId: lot.lot_id, lotNo: lot.lot_no, workOrderId: root?.workOrderId ?? null,
      sameWorkOrder: root !== null && root.workOrderId === roots.get(target.lotId)?.workOrderId,
      producedAt: root === null ? null : producedAt.get(root.rootLotId) ?? null, locations: blocked === null ? allowed : [], blocked,
    };
  });
}

/** 위에서부터 처음 맞는 이유 하나. */
function refillBlocked(target: RefillTarget, lot: LotRow, stocks: readonly StockRow[], reachable: boolean): LotOqcRefillBlockedCode | null {
  if (lot.lot_id === target.lotId) return 'SAME_LOT';
  if (lot.lot_type_code !== PRODUCTION_LOT_TYPE) return 'NOT_PRODUCTION_LOT';
  if (lot.item_id !== target.itemId) return 'DIFFERENT_ITEM';
  if (lot.judgment !== 'ACCEPTED') return 'OQC_NOT_ACCEPTED';
  if (lot.status_code !== 'NORMAL') return 'LOT_NOT_NORMAL';
  if (lot.on_hold) return 'LOT_ON_HOLD';
  if (reachable) return null;
  if (stocks.some((row) => row.availableQty.gt(0))) return 'WAREHOUSE_NOT_ALLOWED';
  if (stocks.some((row) => row.onHandQty.gt(0))) return 'LOT_RESERVED';
  return stocks.some((row) => row.movingQty.gt(0)) ? 'IN_TRANSIT' : 'NO_STOCK';
}

function stocksOf(db: Db, plantId: bigint, lotIds: readonly bigint[]): Promise<StockRow[]> {
  const here = Prisma.sql`FILTER (WHERE b.inventory_status_code <> 'IN_TRANSIT')`;
  return db.$queryRaw<StockRow[]>`
    SELECT b.lot_id AS "lotId", l.location_id AS "locationId", l.location_code AS "locationCode", l.alias_name AS "locationAliasName",
           l.system_role_code AS "systemRoleCode", w.warehouse_id AS "warehouseId", w.warehouse_code AS "warehouseCode",
           w.warehouse_type_code AS "warehouseTypeCode", COALESCE(SUM(b.available_qty) ${here}, 0) AS "availableQty",
           COALESCE(SUM(b.on_hand_qty) ${here}, 0) AS "onHandQty",
           COALESCE(SUM(b.on_hand_qty) FILTER (WHERE b.inventory_status_code = 'IN_TRANSIT'), 0) AS "movingQty"
      FROM inventory.inventory_balance b
      JOIN mdm.location l ON l.location_id = b.location_id
      JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
     WHERE b.lot_id = ANY(${[...lotIds]}::bigint[]) AND b.plant_id = ${plantId} AND b.on_hand_qty > 0
     GROUP BY b.lot_id, l.location_id, w.warehouse_id
     ORDER BY l.location_code, l.location_id`;
}

/**
 * ERP 가 아는 창고 — ERP 는 재공창고를 모르고 생산입고를 ERP W/O 의 창고에 넣는다. 그 창고를 모르는 LOT 은 같은 재공창고 안에서만 같다.
 */
async function erpWarehouses(db: Db, lotIds: readonly bigint[]) {
  const orders = await erpProductOrders(db, lotIds);
  return (lotId: bigint, code: string, type: string): string =>
    type === IN_PROCESS_WAREHOUSE ? orders.get(lotId)?.warehouseCode ?? `${IN_PROCESS_WAREHOUSE}:${code}` : code;
}

/** 생산 일시 — 그 LOT 에 담은 첫 실적의 시각. 나눈 LOT 은 원래 LOT 의 것이다. */
export async function producedAtOf(db: Pick<Db, '$queryRaw'>, rootLotIds: readonly bigint[]): Promise<Map<bigint, Date>> {
  const rows = await db.$queryRaw<{ lot_id: bigint; produced_at: Date }[]>`
    SELECT pa.lot_id, MIN(pr.occurred_at) AS produced_at
      FROM production.production_result_lot_allocation pa
      JOIN production.production_result pr ON pr.production_result_id = pa.production_result_id
     WHERE pa.lot_id = ANY(${[...rootLotIds]}::bigint[]) GROUP BY pa.lot_id`;
  return new Map(rows.map((row) => [row.lot_id, row.produced_at]));
}
