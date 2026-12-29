import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { StockUomTable, regrindOf } from '../../core/bom';
import { byWorkOrder, cancelPendingLotNosMany, workOrderIs, workOrderIssueLinesMany } from '../../core/material-issue/work-order-issues';
import {
  MaterialGroup, ProducedLot, RETURN_TOLERANCE_PCT, ReconcileBlocker, ReconcileLot, ReconcileRow, WIP_LOT_TYPE, WORK_ORDER_LOT_SOURCE, reconcileBlockers, reconcileRows,
  allocationOrigin, wipAutoDeduction, wipQuantitySql, wipReconcileBlocker,
} from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { ADJUSTMENT_KIND, inputUnconfirmed, reflectedReturn, remainingQty, returnNotReceived } from './close-adjustment/close-adjustment-rules';
import { expectedConsumptionMany, regrindShare } from './expected-consumption';
import {
  METHOD_OF, MaterialSummary, ResultFacts, SourceRow, converter, inputMaterials, issueFillMaterials, issueMaterials, producedLots,
} from './final-close-sources';
import { inProcessInputLinesMany } from './in-process-inputs';
import { IssuedLot, IssuedLotFacts, LIVE, loadIssuedLotsMany, receivedTransfersMany } from './issued-lots';
import { stockTablesByDay } from './stock-tables-by-day';
import { WipReconcileOf, wipReconcileOfMany } from './wip-reconcile-load';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const BACKFLUSH = 'BACKFLUSH';
const ADMIN_CONFIRM = 'ADMIN_CONFIRM';

/** 소모 대조(피처 020) — 품목 줄·LOT 재료·막힘. 막힘은 대조 대상 W/O 에서만 있다(출고 취소 대기·반납 미수령은 연동 W/O 만 빼고 모두). */
export interface FinalCloseReconcile {
  rows: ReconcileRow[];
  lots: ReconcileLot[];
  blockers: ReconcileBlocker[];
}

/** 최종 마감·미리보기가 읽는 W/O 한 건의 사실. 수량은 재료 LOT 재고 단위다. */
export interface FinalCloseFacts {
  workOrderId: bigint;
  plantId: bigint | null;
  timezone: string;
  closedAt: Date | null;
  /** 취소된 W/O 의 취소 시각 — 정산할 자재가 없거나 취소가 아니면 null. 취소 시각 칸이 없어 `updated_at` 이다. */
  cancelledAt: Date | null;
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
  /** 매칭 재료 — 자재와 반제품. */
  materials: MaterialSummary[];
  /** 그중 반제품(대조하지 않는다 · FR-001). */
  wipMaterials: MaterialSummary[];
  table: StockUomTable;
  /** 추적 시스템 연동 W/O — 대조·투입 확인 없이, 매칭은 백플러시 투입(FR-017 · 결정 1). */
  trackingSystem: boolean;
  /** 대조 대상 = (`consumption_reconcile` ∨ 취소) ∧ 연동 아님(FR-017·017a). */
  reconcileTarget: boolean;
  issuedLots: IssuedLotFacts;
  inputs: SourceRow[];
  reconcile: FinalCloseReconcile;
  /** 반제품 대조(피처 018) — 앞 공정이 없으면 null. 대상이면 반제품은 투입으로만 매칭하고 부족이면 막는다. */
  wipReconcile: WipReconcileOf | null;
}

/** 매칭 재료 품목들 — 매칭 함수에 그대로 넘긴다. 환산 불가 LOT 은 이미 빠져 있다. */
export function groupsOf(facts: FinalCloseFacts): MaterialGroup[] {
  return facts.materials.map((m) => ({ itemId: m.itemId, uomId: m.uomId, methodCode: METHOD_OF[m.source], portions: m.portions }));
}

/** 한 번에 대조하는 W/O 수 — 목록 거르기는 공장 전체 대기 W/O 를 대조하므로 나눠 읽는다. */
const BATCH = 200;

export async function loadFinalCloseFacts(db: Db, workOrderId: bigint, resultDelta = ZERO): Promise<FinalCloseFacts> {
  const [facts] = await loadBatch(db, [workOrderId], resultDelta);
  if (facts === undefined) throw new NotFoundException('없는 MES W/O 입니다.');
  return facts;
}

/** `loadFinalCloseFacts` 를 여러 W/O 에 한 번에(보낸 순서) — 질의 수가 W/O 수와 상관없다. 없는 W/O 는 빠진다. */
export async function loadFinalCloseFactsMany(db: Db, workOrderIds: readonly bigint[]): Promise<FinalCloseFacts[]> {
  const facts: FinalCloseFacts[] = [];
  for (let at = 0; at < workOrderIds.length; at += BATCH) facts.push(...await loadBatch(db, workOrderIds.slice(at, at + BATCH), ZERO));
  return facts;
}

const ORDER_SELECT = {
  work_order_id: true, status_code: true, closed_at: true, updated_at: true, routing_operation_id: true, work_order_type_code: true,
  routing_operation: { select: { material_input_managed: true } },
  production_line: { select: { plant_id: true } },
  production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
} satisfies Prisma.work_orderSelect;

async function loadBatch(db: Db, workOrderIds: readonly bigint[], resultDelta: Prisma.Decimal): Promise<FinalCloseFacts[]> {
  const found = new Map((await db.work_order.findMany({ where: { work_order_id: { in: [...workOrderIds] } }, select: ORDER_SELECT }))
    .map((row) => [row.work_order_id, row]));
  const ids = workOrderIds.filter((id) => found.has(id));
  if (ids.length === 0) return [];
  const [results, inputs, issues, issuedLots, fills, wipReconcile, cancelPending] = await Promise.all([
    loadResults(db, ids), loadInputs(db, ids), loadIssues(db, ids), loadIssuedLotsMany(db, ids), loadFills(db, ids), wipReconcileOfMany(db, ids),
    cancelPendingLotNosMany(db, ids),
  ]);
  const sources = ids.map((id) => {
    const wo = found.get(id) as NonNullable<ReturnType<typeof found.get>>;
    const timezone = wo.production_plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh';
    const source = {
      id, wo, timezone, today: localDate(new Date(), timezone), results: results.get(id) as OrderResults, inputs: inputs.get(id) ?? [], issues: issues.get(id) ?? [],
      issuedLots: issuedLots.get(id) as IssuedLotFacts, fills: fills.get(id) ?? [], wipReconcile: wipReconcile.get(id) ?? null,
      cancelPending: cancelPending.get(id) ?? [],
    };
    return { ...source, wipFromChain: usesWipChain(source) };
  });
  const [tables, chains, expected] = await Promise.all([
    stockTablesByDay(db, sources.map((s) => ({ today: s.today, itemIds: [...s.inputs, ...s.issues].map((row) => row.itemId) }))),
    wipChainLots(db, sources.filter((s) => s.wipFromChain).map((s) => s.id)),
    expectedConsumptionMany(db, sources.map(({ wo, today, results: { producedTotal } }) => ({
      // 취소된 W/O 는 쓴 자재가 없다 — BOM 을 읽지 않는다.
      bomId: wo.status_code === 'CANCELLED' ? null : wo.production_plan?.bom_id ?? null, baseQty: wo.production_plan?.bom.base_qty ?? null,
      workOrderTypeCode: wo.work_order_type_code, routingOperationId: wo.routing_operation_id, producedTotal: producedTotal.plus(resultDelta), today,
    }))),
  ]);
  const regrinds = await regrindOf(db, expected.flatMap((row) => [...row.keys()]));
  return sources.map((source, index) => factsOf(source, {
    table: tables.get(source.today) as StockUomTable,
    chain: source.wipFromChain ? wipChain(chains.get(source.id) ?? [], source.results.producedTotal) : [],
    expected: regrindShare(regrinds, expected[index], source.issuedLots.lots),
  }));
}

type OrderRow = Prisma.work_orderGetPayload<{ select: typeof ORDER_SELECT }>;
interface OrderSource {
  id: bigint; wo: OrderRow; timezone: string; results: OrderResults; inputs: InputRow[]; issues: TypedRow[]; issuedLots: IssuedLotFacts;
  fills: SourceRow[]; wipReconcile: WipReconcileOf | null; cancelPending: string[];
}

/** 투입이 시스템 백플러시뿐인가 — 연동 W/O 는 그 투입이 재료다(R-7 · 결정 1). */
const backflushOnly = (inputs: readonly InputRow[]) => inputs.length > 0 && inputs.every((row) => row.typeCode === BACKFLUSH);

/** 반제품을 투입 기록이 아니라 옛 자동 연결(`wipChain`)로 세는 W/O — 스캔 미사용 공정 중 백플러시 연동 W/O 와 반제품 대조 대상을 뺀 것. */
function usesWipChain({ wo, inputs, issuedLots, wipReconcile }: Pick<OrderSource, 'wo' | 'inputs' | 'issuedLots' | 'wipReconcile'>): boolean {
  if (wo.routing_operation.material_input_managed) return false;
  return issuedLots.trackingSystem ? !backflushOnly(inputs) : wipReconcile?.target !== true;
}

/** 읽어 둔 재료에서 W/O 하나의 사실을 셈한다 — DB 를 읽지 않는다. */
function factsOf(
  { id: workOrderId, wo, timezone, results: { results, slots, producedTotal }, inputs, issues, issuedLots, fills, wipReconcile, cancelPending }: OrderSource,
  { table, chain, expected }: { table: StockUomTable; chain: MaterialSummary[]; expected: Map<bigint, Prisma.Decimal | null> },
): FinalCloseFacts {
  const plan = wo.production_plan;
  const wipTarget = wipReconcile?.target === true;
  const convert = converter(table);
  const inputScan = wo.routing_operation.material_input_managed;
  const { trackingSystem, reconcileTarget } = issuedLots;
  let materials: MaterialSummary[];
  let wipMaterials: MaterialSummary[];
  if (trackingSystem) {
    // 연동 W/O 는 017 그대로 — 반납은 019 창고 반납만.
    const returns = new Map(issuedLots.lots.map((lot) => [lot.lotId, lot.tally.warehouseReturn]));
    materials = inputScan || backflushOnly(inputs) ? inputMaterials(inputs, issues, returns, convert) : [...issueMaterials(issues, returns, convert), ...chain];
    wipMaterials = chain;
  } else {
    // 자재 = 출고·받은 넘김 순서 + 채움, LOT 마다 반영 반납 + 폐기 + 퍼지 + 보낸 넘김을 덜어 낸다(FR-019). 반제품은 반제품 대조 대상이면 «늘» 투입 기록(관리자 확인은 뒤 ·
    // 018 FR-006·023 — 옛 자동 연결을 부르지 않는다), 아니면 지금 분기(020 FR-020 — 스캔 사용 = 투입, 미사용 = 옛 자동 연결).
    const cut = new Map(issuedLots.lots.map((lot) => [lot.lotId, reflectedReturn(lot.tally).plus(lot.tally.scrapped).plus(lot.tally.purged ?? ZERO).plus(lot.tally.transferredOut)]));
    const wipInputs = inputs.filter((row) => row.lotTypeCode === WIP_LOT_TYPE);
    wipMaterials = inputScan || wipTarget ? inputMaterials(wipInputs, [], new Map(), convert) : chain;
    materials = [...issueFillMaterials(issues.filter((row) => row.lotTypeCode !== WIP_LOT_TYPE), fills, cut, convert), ...wipMaterials];
  }
  const cancelled = wo.status_code === 'CANCELLED';
  const reconcile = reconcileOf(expected, issuedLots);
  const wipBlocker = wipReconcile === null || cancelled ? null : wipReconcileBlocker(wipReconcile.target, wipReconcile);
  if (wipBlocker !== null) reconcile.blockers.push(wipBlocker);
  // 최종 마감하면 그 출고는 취소할 수 없다 — 놔두면 나간 자재가 재고에도 ERP 소모에도 없다. 다른 막힘은 이 출고를 뺀 셈이라 먼저 보인다.
  if (!trackingSystem && cancelPending.length > 0) reconcile.blockers.unshift({ code: 'ISSUE_CANCEL_PENDING', lotNos: cancelPending });
  const products = producedLots(results, slots);
  return {
    workOrderId, plantId: plan?.production_order.plant_id ?? wo.production_line?.plant_id ?? null, timezone, closedAt: wo.closed_at,
    cancelledAt: cancelled && issuedLots.lots.length > 0 ? wo.updated_at : null,
    statusCode: wo.status_code, inputScan, bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null,
    routingOperationId: wo.routing_operation_id, workOrderTypeCode: wo.work_order_type_code,
    products, productLotNos: new Map(slots.map((slot) => [slot.lotId, slot.lotNo])), producedTotal, materials, wipMaterials, table,
    trackingSystem, reconcileTarget, issuedLots, inputs, reconcile, wipReconcile,
  };
}

export function reconcileLots(facts: IssuedLotFacts, available: (lot: IssuedLot) => Prisma.Decimal = (lot) => remainingQty(lot.tally)): ReconcileLot[] {
  return facts.lots.map((lot) => ({
    lotNo: lot.lotNo, itemId: lot.itemId, issued: lot.tally.issued, returned: reflectedReturn(lot.tally), scrapped: lot.tally.scrapped,
    filled: lot.tally.filled, remaining: available(lot), unconfirmed: inputUnconfirmed(lot.tally, facts),
    transferredIn: lot.tally.transferredIn, transferredOut: lot.tally.transferredOut, purged: lot.tally.purged ?? ZERO,
  }));
}

/**
 * 품목 대조 줄과 막힘 — 막힘은 대조 대상 W/O 만(연동·020 전 W/O 는 대조하지 않는다).
 * 창고가 안 받은 반납은 대조하지 않는 W/O(재작업 등)도 막는다 — 그 W/O 도 ERP 소모를 최종 마감 때 보낸다.
 */
function reconcileOf(expected: Map<bigint, Prisma.Decimal | null>, facts: IssuedLotFacts): FinalCloseReconcile {
  const lots = reconcileLots(facts);
  const rows = reconcileRows(expected, lots, RETURN_TOLERANCE_PCT);
  const blockers = facts.reconcileTarget ? reconcileBlockers(rows, lots) : [];
  const waiting = facts.trackingSystem ? [] : facts.lots.filter((lot) => returnNotReceived(lot.tally).greaterThan(0)).map((lot) => lot.lotNo);
  if (waiting.length > 0) blockers.push({ code: 'RETURN_NOT_RECEIVED', lotNos: waiting });
  return { rows, lots, blockers };
}

/** 채움(취소 안 된 것) — 등록 순서. 수량은 LOT 재고 단위다. */
async function loadFills(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, SourceRow[]>> {
  const rows = await db.work_order_close_adjustment.findMany({
    where: { work_order_id: { in: [...workOrderIds] }, kind_code: ADJUSTMENT_KIND.FILL, cancelled_at: null },
    orderBy: { work_order_close_adjustment_id: 'asc' },
    select: { work_order_id: true, work_order_close_adjustment_id: true, item_id: true, lot_id: true, qty: true, uom_id: true, created_at: true },
  });
  const lots = new Map((await db.lot.findMany({ where: { lot_id: { in: rows.map((row) => row.lot_id) } }, select: { lot_id: true, lot_no: true, uom_id: true } }))
    .map((lot) => [lot.lot_id, lot]));
  return byWorkOrder(rows, (row) => ({
    id: row.work_order_close_adjustment_id, itemId: row.item_id, lotId: row.lot_id, lotNo: lots.get(row.lot_id)?.lot_no ?? '',
    lotUomId: lots.get(row.lot_id)?.uom_id ?? (row.uom_id as bigint), qty: row.qty ?? ZERO, uomId: row.uom_id as bigint, at: row.created_at,
  }));
}

const SLOT_SELECT = { source_id: true, lot_id: true, lot_no: true, work_order_lot_seq: true } satisfies Prisma.lotSelect;

interface OrderResults { results: ResultFacts[]; slots: { lotId: bigint; lotNo: string; seq: number | null }[]; producedTotal: Prisma.Decimal }

/** 정정 반영 잎 실적마다 양품·불량과 현재 배분(`allocationOrigin` · 0 행은 뺀다), 그 W/O 의 생산 LOT(이어받아 채운 LOT 포함). 실적 합만 여럿에 읽을 때는 `producedTotalsOf`. */
async function loadResults(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, OrderResults>> {
  const [resultRows, own] = await Promise.all([
    db.production_result.findMany({
      where: { work_order_id: { in: [...workOrderIds] } },
      select: {
        work_order_id: true, production_result_id: true, corrects_production_result_id: true, occurred_at: true,
        good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true,
        production_result_lot_allocation: { select: { lot_id: true, allocated_qty: true } },
      },
    }),
    db.lot.findMany({
      where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: { in: [...workOrderIds] } }, select: SLOT_SELECT,
    }),
  ]);
  const rows = byWorkOrder(resultRows, (row) => row);
  const ownIds = new Set(own.map((lot) => lot.lot_id));
  const inherited = [...new Set(resultRows.flatMap((row) => row.production_result_lot_allocation.map((allocation) => allocation.lot_id)))].filter((id) => !ownIds.has(id));
  const lots = inherited.length === 0 ? own : [...own, ...await db.lot.findMany({ where: { lot_id: { in: inherited } }, select: SLOT_SELECT })];
  return new Map(workOrderIds.map((id) => {
    const filled = new Set((rows.get(id) ?? []).flatMap((row) => row.production_result_lot_allocation.map((allocation) => allocation.lot_id)));
    // 이어받은 LOT 은 자기 LOT 보다 먼저 채운다 — 순번은 LOT 을 만든 W/O 의 것이라 쓰지 않고 맨 앞(0)에 둔다.
    const slots = lots.filter((lot) => lot.source_id === id || filled.has(lot.lot_id))
      .map((lot) => ({ lotId: lot.lot_id, lotNo: lot.lot_no, seq: lot.source_id === id ? lot.work_order_lot_seq : 0 }));
    return [id, { ...resultFactsOf(rows.get(id) ?? []), slots }];
  }));
}

interface ResultRow {
  production_result_id: bigint; corrects_production_result_id: bigint | null; occurred_at: Date;
  good_qty: Prisma.Decimal; defect_qty: Prisma.Decimal; hold_qty: Prisma.Decimal; scrap_qty: Prisma.Decimal; rework_qty: Prisma.Decimal;
  production_result_lot_allocation: { lot_id: bigint; allocated_qty: Prisma.Decimal }[];
}
function resultFactsOf(rows: readonly ResultRow[]): Pick<OrderResults, 'results' | 'producedTotal'> {
  const byId = new Map(rows.map((row) => [row.production_result_id, row]));
  const corrected = new Set(rows.flatMap((row) => (row.corrects_production_result_id === null ? [] : [row.corrects_production_result_id])));
  const results: ResultFacts[] = [];
  let producedTotal = ZERO;
  for (const row of rows.filter((r) => !corrected.has(r.production_result_id))) {
    const origin = allocationOrigin(row, byId);
    const otherQty = row.defect_qty.plus(row.hold_qty).plus(row.scrap_qty).plus(row.rework_qty);
    producedTotal = producedTotal.plus(row.good_qty).plus(otherQty);
    results.push({
      goodQty: row.good_qty, otherQty, occurredAt: (origin ?? row).occurred_at,
      allocations: (origin?.production_result_lot_allocation ?? []).filter((a) => !a.allocated_qty.isZero())
        .map((a) => ({ lotId: a.lot_id, qty: a.allocated_qty })),
    });
  }
  return { results, producedTotal };
}

/** 여러 W/O 의 실적 합 — `loadResults` 의 `producedTotal` 과 같은 셈(정정된 줄은 빼고 정정 줄이 대신 선다). 실적이 없는 W/O 는 빠진다. */
export async function producedTotalsOf(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await db.$queryRaw<{ work_order_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT r.work_order_id, SUM(r.good_qty + r.defect_qty + r.hold_qty + r.scrap_qty + r.rework_qty) AS qty
      FROM production.production_result r
     WHERE r.work_order_id = ANY(${[...workOrderIds]}::bigint[])
       AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id)
     GROUP BY r.work_order_id`;
  return new Map(rows.map((row) => [row.work_order_id, new Prisma.Decimal(row.qty)]));
}

type Row = {
  work_order_id: bigint; id: bigint; item_id: bigint; lot_id: bigint; lot_no: string; lot_uom_id: bigint; lot_type_code: string; qty: Prisma.Decimal; uom_id: bigint; at: Date;
  path_code?: string | null;
};
type TypedRow = SourceRow & { lotTypeCode: string };
const sourceRow = (row: Row): TypedRow => ({
  id: row.id, itemId: row.item_id, lotId: row.lot_id, lotNo: row.lot_no, lotUomId: row.lot_uom_id, qty: new Prisma.Decimal(row.qty), uomId: row.uom_id, at: row.at,
  lotTypeCode: row.lot_type_code,
  // 관리자 반제품 투입 확인은 현장 투입 «뒤»에 매칭한다(피처 018 FR-006) — 등록 시각이 현장 투입보다 앞서도.
  ...(row.path_code === ADMIN_CONFIRM ? { rank: 1 } : {}),
});

type InputRow = TypedRow & { typeCode: string };
async function loadInputs(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, InputRow[]>> {
  const rows = await db.$queryRaw<(Row & { type_code: string })[]>`
    SELECT mc.work_order_id, mc.material_consumption_id AS id, mc.item_id, mc.lot_id, l.lot_no, l.uom_id AS lot_uom_id, l.lot_type_code, mc.input_qty AS qty, mc.uom_id,
           mc.occurred_at AS at, mc.consumption_type_code AS type_code, mc.input_path_code AS path_code
      FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id
     WHERE ${workOrderIs(Prisma.sql`mc.work_order_id`, workOrderIds)} AND ${LIVE}`;
  return byWorkOrder(rows, (row) => ({ ...sourceRow(row), typeCode: row.type_code }));
}

/**
 * 그 W/O 귀속 출고 — core 공용 조회(019 반납 귀속과 같은 경로). 재공에서 바로 투입받은 줄이 투입 시각 자리에 함께 선다.
 * 넘겨받은 자재 LOT 도 넘김 시각 자리에 출고 덩이로 선다 — 받은 W/O 의 계보가 그 LOT 을 받은 양만큼 잇는다.
 */
async function loadIssues(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, TypedRow[]>> {
  const [issued, inProcess, received] = await Promise.all([
    workOrderIssueLinesMany(db, workOrderIds), inProcessInputLinesMany(db, workOrderIds), receivedTransfersMany(db, workOrderIds),
  ]);
  const lots = new Map((await db.lot.findMany({
    where: { lot_id: { in: [...received.values()].flatMap((rows) => rows.map((row) => row.lotId)) } }, select: { lot_id: true, lot_no: true, uom_id: true, lot_type_code: true },
  })).map((lot) => [lot.lot_id, lot]));
  return new Map(workOrderIds.map((id) => {
    const transfers: TypedRow[] = (received.get(id) ?? []).flatMap((row) => {
      const lot = lots.get(row.lotId);
      return lot === undefined ? [] : [{
        id: row.id, itemId: row.itemId, lotId: row.lotId, lotNo: lot.lot_no, lotUomId: lot.uom_id, qty: row.qty, uomId: lot.uom_id, at: row.at, lotTypeCode: lot.lot_type_code,
      }];
    });
    return [id, [...[...(issued.get(id) ?? []), ...(inProcess.get(id) ?? [])].map((row) => ({
      id: row.goodsIssueLineId, itemId: row.itemId, lotId: row.lotId, lotNo: row.lotNo, lotUomId: row.lotUomId, qty: row.qty, uomId: row.uomId, at: row.issuedAt,
      lotTypeCode: row.lotTypeCode,
    })), ...transfers]];
  }));
}

/**
 * 옛 자동 연결(018 대조 대상이 아닌 W/O 의 스캔 미사용 공정) — 선후행으로 이어진 바로 앞 공정 W/O 의 생산 LOT 을 생산 순서로,
 * 이 W/O 실적 합만큼 자동 차감(G-1). LOT 마다 상한은 남은 수량(018 R-1 — 투입·다른 옛 자동 연결·조정을 뺀 값)이다.
 */
interface ChainLot { work_order_id: bigint; lot_id: bigint; item_id: bigint; uom_id: bigint; remaining: Prisma.Decimal }
async function wipChainLots(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, ChainLot[]>> {
  if (workOrderIds.length === 0) return new Map();
  return byWorkOrder(await db.$queryRaw<ChainLot[]>`
    SELECT dep.successor_work_order_id AS work_order_id, l.lot_id, l.item_id, l.uom_id, q.remaining
      FROM production.work_order_dependency dep
      JOIN trace.lot l ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND l.source_id = dep.predecessor_work_order_id
      CROSS JOIN LATERAL (${wipQuantitySql(Prisma.sql`l.lot_id`)}) q
     WHERE ${workOrderIs(Prisma.sql`dep.successor_work_order_id`, workOrderIds)}
     ORDER BY dep.predecessor_work_order_id, l.work_order_lot_seq NULLS LAST, l.lot_id`, (row) => row);
}

function wipChain(lots: readonly ChainLot[], demand: Prisma.Decimal): MaterialSummary[] {
  if (lots.length === 0) return [];
  const taken = wipAutoDeduction(demand, lots.map((lot) => ({ lotId: lot.lot_id, remaining: new Prisma.Decimal(lot.remaining) })));
  const used = taken.reduce((acc, row) => acc.plus(row.qty), ZERO);
  return [{
    itemId: lots[0].item_id, uomId: lots[0].uom_id, source: 'WIP_CHAIN', issueQty: ZERO, inputQty: null, returnQty: ZERO, usedQty: used, leftoverQty: ZERO,
    portions: taken, unconvertibleLotNos: [],
  }];
}
