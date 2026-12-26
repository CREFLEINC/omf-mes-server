import { Prisma } from '@prisma/client';

import { productReceivable } from '../../core/lot/product-receivable';
import { PRODUCTION_LOT_TYPE } from '../../core/lot';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { findInspectionPlanVersion } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../planning/production-plan/plan-window';
import { lotOqcJudgments } from './lot-oqc-judgment';
import { retestableNonconformanceId } from './lot-oqc-retest';
import { lotReworkState } from './lot-oqc-rework';
import { lotOqcBlocked } from './lot-oqc-rules';
import { OQC } from './oqc-lot-result';

const LOT_SELECT = {
  lot_id: true, lot_no: true, lot_type_code: true, status_code: true, item_id: true, uom_id: true,
  item: { select: { item_code: true, item_name: true, erp_spec: true, serial_control_type_code: true } }, uom: { select: { uom_code: true } },
  plant: { select: { timezone_code: true } },
  lot_hold: { where: { released_at: null }, select: { lot_hold_id: true }, take: 1 },
} satisfies Prisma.lotSelect;

/** 생산 창고 OQC 판정의 사실 — 스캔 조회와 저장이 같은 것을 읽는다. `at` 은 검사기준을 고르는 시각. 그 공장의 LOT 이 아니면 null. */
export async function lotOqcState(db: Prisma.TransactionClient, plantId: bigint, where: { lot_id: bigint } | { lot_no: string }, at: Date) {
  const lot = await db.lot.findFirst({ where: { ...where, plant_id: plantId }, select: LOT_SELECT });
  if (lot === null) return null;
  const last = (await lotOqcJudgments(db, [lot.lot_id])).get(lot.lot_id) ?? null;
  const rework = await lotReworkState(db, lot.lot_id);
  const retestOf = lot.status_code === 'DEFECTIVE' ? await retestableNonconformanceId(db, lot.lot_id) : null;
  const withDefect = last?.judgmentCode === 'HELD' || rework === 'DONE' || retestOf !== null;
  const [stocks, preReceiptQty, picked, planVersionId] = await Promise.all([
    inspectableStocks(db, plantId, lot.lot_id, withDefect),
    preReceiptQtyOf(db, plantId, lot.lot_id, lot.lot_type_code),
    db.shipment_request_lot.count({ where: { lot_id: lot.lot_id, status_code: 'PICKED' } }),
    findInspectionPlanVersion(db, OQC, Number(lot.item_id), localDate(at, lot.plant.timezone_code)),
  ]);
  const blocked = lotOqcBlocked({
    lotTypeCode: lot.lot_type_code, lotStatusCode: lot.status_code, lastJudgmentCode: last?.judgmentCode ?? null,
    rework, retestable: retestOf !== null, openHold: lot.lot_hold.length > 0, picked: picked > 0, stocked: stocks.length > 0 || preReceiptQty.gt(0), planFound: planVersionId !== null,
  });
  return { lot, stocks, preReceiptQty, last, planVersionId, blocked, retestOf, withDefect };
}

/**
 * 제품 입고 전 수량 — 라인에서 나온 뒤 아직 제품 창고에 넣지 않은 양(사용자 결정 2026-12-21: 현장은 생산 완제품 창고로 옮기기 전에 OQC 를 한다).
 * 입고한 양은 `inspectableStocks` 가 이미 세므로 겹치지 않는다. 생산 LOT 이 아니면 0.
 */
async function preReceiptQtyOf(db: Prisma.TransactionClient, plantId: bigint, lotId: bigint, lotTypeCode: string): Promise<Prisma.Decimal> {
  if (lotTypeCode !== PRODUCTION_LOT_TYPE) return new Prisma.Decimal(0);
  const [receivable, leaving] = await Promise.all([productReceivable(db, lotId), leavingInProcessQty(db, plantId, lotId)]);
  return receivable.notReceivedQty.plus(leaving);
}

/**
 * 재공창고에서 재고 이동으로 제품 창고에 보냈고 아직 도착 확정하지 않은 양 — 라인에서 나와 입고되기 전이라 입고 전 수량이다(사용자 결정 2026-12-24).
 * ⛔ 제품 창고끼리의 이동은 세지 않는다 — 영업 창고로 가는 중에 불합격하면 불량품이 그대로 영업 창고에 도착한다.
 * 도착은 한 번뿐이라 덜 받은 이동의 나머지는 차이 처리 대상이다 — 세지 않는다.
 */
async function leavingInProcessQty(db: Pick<Prisma.TransactionClient, 'stock_transfer_line'>, plantId: bigint, lotId: bigint): Promise<Prisma.Decimal> {
  const { _sum } = await db.stock_transfer_line.aggregate({
    where: {
      lot_id: lotId,
      stock_transfer: {
        received_at: null, status_code: 'REGISTERED',
        warehouse_stock_transfer_from_warehouse_idTowarehouse: { warehouse_type_code: IN_PROCESS_WAREHOUSE },
        warehouse_stock_transfer_to_warehouse_idTowarehouse: { plant_id: plantId, warehouse_type_code: 'PRODUCT', is_defect: false },
      },
    },
    _sum: { shipped_qty: true },
  });
  return _sum.shipped_qty ?? new Prisma.Decimal(0);
}

/**
 * 그 공장 제품 창고(불량창고 제외)의 LOT 재고 — 창고마다 합. 영업·생산 창고를 가르는 값이 없어 제품 창고를 모두 본다.
 * ⭐ 보류 LOT 과 재작업을 마친 LOT 은 불량창고 재고도 센다(사용자 결정 2026-12-17) — 제품 창고로 옮길 수 없어, 거기서 다시 검사하지 못하면 나올 길이 없다.
 *    재작업창고(omf-all-around#523) 재고도 같은 이유로 함께 센다.
 */
function inspectableStocks(db: Pick<Prisma.TransactionClient, '$queryRaw'>, plantId: bigint, lotId: bigint, withDefect: boolean) {
  return db.$queryRaw<{ warehouse_id: bigint; warehouse_code: string; warehouse_name: string; qty: Prisma.Decimal }[]>`
    SELECT w.warehouse_id, w.warehouse_code, w.warehouse_name, SUM(b.on_hand_qty) AS qty
      FROM inventory.inventory_balance b
      JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
     WHERE b.lot_id = ${lotId} AND b.plant_id = ${plantId} AND b.on_hand_qty > 0 AND b.inventory_status_code <> 'IN_TRANSIT'
       AND ((w.warehouse_type_code = 'PRODUCT' AND NOT w.is_defect) OR (${withDefect} AND (w.is_defect OR w.warehouse_type_code = 'REWORK')))
     GROUP BY w.warehouse_id, w.warehouse_code, w.warehouse_name
     ORDER BY w.warehouse_code`;
}
