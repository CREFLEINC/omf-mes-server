import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { StockUomTable, loadStockUomTable, toStockUom } from '../../core/bom';
import { MaterialGroup, ProducedLot, WORK_ORDER_LOT_SOURCE, wipAutoDeduction } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import {
  Convert, METHOD_OF, MaterialSummary, ResultFacts, SourceRow, inputMaterials, issueMaterials, producedLots,
} from './final-close-sources';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
/** 정정된 원 투입은 뺀다 — 계보·반제품 남은 수량과 같은 판정(`flow-sql.ts` `LIVE_CONSUMPTION`). */
const LIVE = Prisma.sql`NOT EXISTS (SELECT 1 FROM production.material_consumption cx WHERE cx.corrects_consumption_id = mc.material_consumption_id)`;
const BACKFLUSH = 'BACKFLUSH';

/** 최종 마감·미리보기가 읽는 W/O 한 건의 사실. 수량은 재료 LOT 재고 단위다. */
export interface FinalCloseFacts {
  workOrderId: bigint;
  plantId: bigint | null;
  timezone: string;
  closedAt: Date | null;
  statusCode: string;
  inputScan: boolean;
  bomId: bigint | null;
  baseQty: Prisma.Decimal | null;
  routingOperationId: bigint;
  workOrderTypeCode: string;
  products: ProducedLot[];
  productLotNos: Map<bigint, string>;
  /** 이 W/O 실적 합(양품 + 불량·보류·폐기·재작업, 정정 반영). */
  producedTotal: Prisma.Decimal;
  materials: MaterialSummary[];
  table: StockUomTable;
}

/** 매칭 재료 품목들 — 매칭 함수에 그대로 넘긴다. 환산 불가 LOT 은 이미 빠져 있다. */
export function groupsOf(facts: FinalCloseFacts): MaterialGroup[] {
  return facts.materials.map((m) => ({ itemId: m.itemId, uomId: m.uomId, methodCode: METHOD_OF[m.source], portions: m.portions }));
}

export async function loadFinalCloseFacts(db: Db, workOrderId: bigint): Promise<FinalCloseFacts> {
  const wo = await db.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: {
      status_code: true, closed_at: true, routing_operation_id: true, work_order_type_code: true,
      routing_operation: { select: { material_input_managed: true } },
      production_line: { select: { plant_id: true } },
      production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (wo === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const plan = wo.production_plan;
  const timezone = plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh';
  const { results, slots, producedTotal } = await loadResults(db, workOrderId);
  const [inputs, issues, returns] = await Promise.all([loadInputs(db, workOrderId), loadIssues(db, workOrderId), loadReturns(db, workOrderId)]);
  const table = await loadStockUomTable(db, [...inputs, ...issues].map((row) => row.itemId), localDate(new Date(), timezone));
  const convert = converter(table);
  const inputScan = wo.routing_operation.material_input_managed;
  // 투입이 시스템 백플러시뿐인 W/O(추적 시스템 연동)는 그 투입이 재료다 — 출고보다 정확하다(R-7).
  const backflushOnly = inputs.length > 0 && inputs.every((row) => row.typeCode === BACKFLUSH);
  const materials = inputScan || backflushOnly
    ? inputMaterials(inputs, issues, returns, convert)
    : [...issueMaterials(issues, returns, convert), ...(await wipChain(db, workOrderId, producedTotal))];
  const products = producedLots(results, slots);
  return {
    workOrderId, plantId: plan?.production_order.plant_id ?? wo.production_line?.plant_id ?? null, timezone, closedAt: wo.closed_at,
    statusCode: wo.status_code, inputScan, bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null,
    routingOperationId: wo.routing_operation_id, workOrderTypeCode: wo.work_order_type_code,
    products, productLotNos: new Map(slots.map((slot) => [slot.lotId, slot.lotNo])), producedTotal, materials, table,
  };
}

/** 그 품목의 `from` 단위 수량을 `to` 단위로 — 품목 환산 → 공통 환산(`core/bom/stock-uom`). */
function converter(table: StockUomTable): Convert {
  return (itemId, qty, fromUomId, toUomId) => {
    const view: StockUomTable = { ...table, stockUomOf: new Map(table.stockUomOf).set(itemId, toUomId) };
    return toStockUom(view, itemId, fromUomId, qty).stockQty;
  };
}

/** 정정 반영 잎 실적마다 양품·불량과 배분(없으면 처음 배분을 가진 조상의 것), 그 W/O 의 선발행 슬롯. */
async function loadResults(db: Db, workOrderId: bigint) {
  const [rows, slotRows] = await Promise.all([
    db.production_result.findMany({
      where: { work_order_id: workOrderId },
      select: {
        production_result_id: true, corrects_production_result_id: true, occurred_at: true,
        good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true,
        production_result_lot_allocation: { select: { lot_id: true, allocated_qty: true } },
      },
    }),
    db.lot.findMany({
      where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId },
      select: { lot_id: true, lot_no: true, work_order_lot_seq: true },
    }),
  ]);
  const byId = new Map(rows.map((row) => [row.production_result_id, row]));
  const corrected = new Set(rows.flatMap((row) => (row.corrects_production_result_id === null ? [] : [row.corrects_production_result_id])));
  const results: ResultFacts[] = [];
  let producedTotal = ZERO;
  for (const row of rows.filter((r) => !corrected.has(r.production_result_id))) {
    let origin: (typeof rows)[number] | undefined = row;
    while (origin !== undefined && origin.production_result_lot_allocation.length === 0 && origin.corrects_production_result_id !== null) {
      origin = byId.get(origin.corrects_production_result_id);
    }
    const otherQty = row.defect_qty.plus(row.hold_qty).plus(row.scrap_qty).plus(row.rework_qty);
    producedTotal = producedTotal.plus(row.good_qty).plus(otherQty);
    results.push({
      goodQty: row.good_qty, otherQty, occurredAt: (origin ?? row).occurred_at,
      allocations: (origin?.production_result_lot_allocation ?? []).map((a) => ({ lotId: a.lot_id, qty: a.allocated_qty })),
    });
  }
  const slots = slotRows.map((slot) => ({ lotId: slot.lot_id, lotNo: slot.lot_no, seq: slot.work_order_lot_seq }));
  return { results, slots, producedTotal };
}

type Row = { id: bigint; item_id: bigint; lot_id: bigint; lot_no: string; lot_uom_id: bigint; qty: Prisma.Decimal; uom_id: bigint; at: Date };
const sourceRow = (row: Row): SourceRow => ({
  id: row.id, itemId: row.item_id, lotId: row.lot_id, lotNo: row.lot_no, lotUomId: row.lot_uom_id, qty: new Prisma.Decimal(row.qty), uomId: row.uom_id, at: row.at,
});

async function loadInputs(db: Db, workOrderId: bigint): Promise<(SourceRow & { typeCode: string })[]> {
  const rows = await db.$queryRaw<(Row & { type_code: string })[]>`
    SELECT mc.material_consumption_id AS id, mc.item_id, mc.lot_id, l.lot_no, l.uom_id AS lot_uom_id, mc.input_qty AS qty, mc.uom_id,
           mc.occurred_at AS at, mc.consumption_type_code AS type_code
      FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id
     WHERE mc.work_order_id = ${workOrderId} AND ${LIVE}`;
  return rows.map((row) => ({ ...sourceRow(row), typeCode: row.type_code }));
}

/** 그 W/O 출고 — 출고 요청(WORK_ORDER) → 피킹 → 출고 라인 경로, 전기됐고 취소 안 된 것(019 반납 귀속과 같은 경로). */
async function loadIssues(db: Db, workOrderId: bigint): Promise<SourceRow[]> {
  const rows = await db.$queryRaw<Row[]>`
    SELECT gil.goods_issue_line_id AS id, gil.item_id, gil.lot_id, l.lot_no, l.uom_id AS lot_uom_id, gil.issue_qty AS qty, gil.uom_id,
           gi.issued_at AS at
      FROM logistics.goods_issue_line gil
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
      JOIN logistics.picking_line pl ON pl.picking_line_id = gil.picking_line_id
      JOIN logistics.material_issue_request_line mirl ON mirl.material_issue_request_line_id = pl.material_issue_request_line_id
      JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = mirl.material_issue_request_id
      JOIN trace.lot l ON l.lot_id = gil.lot_id
     WHERE mir.request_type_code = 'WORK_ORDER' AND mir.work_order_id = ${workOrderId}
       AND gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL`;
  return rows.map(sourceRow);
}

/** 그 W/O 에 귀속된 반납 합(019) — 반납 입고된(RECEIVED) 줄만. 귀속 없음 줄·옛 「요청」 줄은 세지 않는다. */
async function loadReturns(db: Db, workOrderId: bigint): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await db.$queryRaw<{ lot_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT mrl.lot_id, SUM(mrl.return_qty) AS qty
      FROM production.material_return_line mrl JOIN production.material_return mr ON mr.material_return_id = mrl.material_return_id
     WHERE mrl.work_order_id = ${workOrderId} AND mr.status_code = 'RECEIVED'
     GROUP BY mrl.lot_id`;
  return new Map(rows.map((row) => [row.lot_id, new Prisma.Decimal(row.qty)]));
}

/**
 * 스캔 미사용 공정의 반제품 — 선후행으로 이어진 바로 앞 공정 W/O 의 생산 LOT 을 생산 순서로, 이 W/O 실적 합만큼 자동 차감(G-1).
 * LOT 마다 상한은 「실적 배분 합 − 다른 W/O 투입」(018 조정은 아직 없다).
 */
async function wipChain(db: Db, workOrderId: bigint, demand: Prisma.Decimal): Promise<MaterialSummary[]> {
  const lots = await db.$queryRaw<{ lot_id: bigint; item_id: bigint; uom_id: bigint; produced: Prisma.Decimal; elsewhere: Prisma.Decimal }[]>`
    SELECT l.lot_id, l.item_id, l.uom_id,
           COALESCE((SELECT SUM(a.allocated_qty) FROM production.production_result_lot_allocation a WHERE a.lot_id = l.lot_id), 0) AS produced,
           COALESCE((SELECT SUM(mc.input_qty) FROM production.material_consumption mc
                      WHERE mc.lot_id = l.lot_id AND mc.work_order_id <> ${workOrderId} AND ${LIVE}), 0) AS elsewhere
      FROM production.work_order_dependency dep
      JOIN trace.lot l ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND l.source_id = dep.predecessor_work_order_id
     WHERE dep.successor_work_order_id = ${workOrderId}
     ORDER BY dep.predecessor_work_order_id, l.work_order_lot_seq NULLS LAST, l.lot_id`;
  if (lots.length === 0) return [];
  const taken = wipAutoDeduction(demand, lots.map((lot) => ({
    lotId: lot.lot_id, produced: new Prisma.Decimal(lot.produced), consumedElsewhere: new Prisma.Decimal(lot.elsewhere),
  })));
  const used = taken.reduce((acc, row) => acc.plus(row.qty), ZERO);
  return [{
    itemId: lots[0].item_id, uomId: lots[0].uom_id, source: 'WIP_CHAIN', issueQty: ZERO, inputQty: null, returnQty: ZERO, usedQty: used, leftoverQty: ZERO,
    portions: taken, unconvertibleLotNos: [],
  }];
}
