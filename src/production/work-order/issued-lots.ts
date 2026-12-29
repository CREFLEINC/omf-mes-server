import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { WIP_LOT_TYPE } from '../../core/lot';
import { openPreInputDefects } from '../../core/material-issue/pre-input-defect';
import { WorkOrderIssueLine, byWorkOrder, workOrderIs, workOrderIssueLinesMany } from '../../core/material-issue/work-order-issues';
import { localDate } from '../../planning/production-plan/plan-window';
import {
  ADJUSTMENT_KIND, InputState, LotTally, inputRequired, inputStateOf, reflectedReturn, remainingQty, usableQty,
} from './close-adjustment/close-adjustment-rules';
import { Convert, converter } from './final-close-sources';
import { inProcessInputLinesMany } from './in-process-inputs';
import { stockTablesByDay } from './stock-tables-by-day';
import { TRACKING_FACTS_SELECT, isTrackingWorkOrder } from './tracking-work-order';
import { countedConsumption } from '../../core/lot/counted-consumption';

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
/** mc 별칭의 투입 중 정정된 원 투입과 취소를 뺀다. */
export const LIVE = Prisma.sql`NOT EXISTS (SELECT 1 FROM production.material_consumption cx WHERE cx.corrects_consumption_id = mc.material_consumption_id) AND ${countedConsumption('mc')}`;

/** W/O 자재 LOT 하나 — 셈 재료(`tally`)와 화면에 보일 이름. 수량은 LOT 재고 단위다. */
export interface IssuedLot {
  lotId: bigint;
  lotNo: string;
  itemId: bigint;
  itemCode: string;
  itemName: string;
  /** LOT 유형 — 자재(MATERIAL) 또는 재공에서 바로 받은 생산 LOT(PRODUCTION). 반제품(WIP)은 줄이 없다. */
  lotTypeCode: string;
  uomId: bigint;
  uomCode: string;
  tally: LotTally;
  /** 마지막 W/O 출고 시각 — 채움으로만 들어온 LOT 은 `null`. */
  lastIssuedAt: Date | null;
  /** 이 W/O 의 마지막 투입 시각(정정·취소된 투입은 뺀다) — 투입이 없으면 `null`. */
  lastScannedAt: Date | null;
}

/** W/O 의 출고 LOT 사실 — 투입 확인 판정 범위(스캔 사용 공정 · 대조 대상)를 함께 든다. */
export interface IssuedLotFacts {
  workOrderId: bigint;
  inputScan: boolean;
  /** 대조 대상 = (`consumption_reconcile` ∨ 취소) ∧ 연동 W/O 아님(FR-017·017a). */
  reconcileTarget: boolean;
  trackingSystem: boolean;
  lots: IssuedLot[];
}

const blank = (): LotTally => ({
  issued: ZERO, fieldReturn: ZERO, warehouseReturn: ZERO, stockReturn: ZERO, scrapped: ZERO, filled: ZERO, scanned: false, confirmed: false,
  transferredIn: ZERO, transferredOut: ZERO, purged: ZERO,
});

/**
 * W/O 귀속 출고 LOT 마다 출고·현장 반납·창고 반납(019 귀속 RECEIVED)·폐기·채움·투입 스캔·투입 확인(피처 020 contracts §4).
 * 반제품 LOT 은 빼고, 채움 LOT 은 출고가 없어도 줄이 있다. 취소된 기록은 세지 않는다.
 * 재공에서 바로 투입받은 양은 출고량에 든다 — 출고 전표는 없지만 그만큼 재공 재고가 이 W/O 로 나갔다(`in-process-inputs.ts`).
 * 넘김(사용자 결정 2026-12-10)은 보낸 W/O 에서 빠지고 받은 W/O 에 더해진다 — 넘김으로만 받은 LOT 도 출고 없이 줄이 있다.
 */
export async function loadIssuedLots(db: Db, workOrderId: bigint): Promise<IssuedLotFacts> {
  const facts = (await loadIssuedLotsMany(db, [workOrderId])).get(workOrderId);
  if (facts === undefined) throw new NotFoundException('없는 MES W/O 입니다.');
  return facts;
}

/** `loadIssuedLots` 를 여러 W/O 에 한 번에 — 질의 수가 W/O 수와 상관없다. 없는 W/O 는 빠진다. */
export async function loadIssuedLotsMany(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, IssuedLotFacts>> {
  const ids = [...new Set(workOrderIds)];
  const orders = await db.work_order.findMany({
    where: { work_order_id: { in: ids } },
    select: {
      ...TRACKING_FACTS_SELECT, work_order_id: true, status_code: true, consumption_reconcile: true, routing_operation: { select: { material_input_managed: true } },
      production_plan: { select: { created_automatically: true, production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (orders.length === 0) return new Map();
  const [issues, inProcess, returns, adjustments, received, purges, openDefect] = await Promise.all([
    workOrderIssueLinesMany(db, ids),
    inProcessInputLinesMany(db, ids),
    db.$queryRaw<ReturnRow[]>`
      SELECT mrl.work_order_id, mrl.lot_id, SUM(mrl.return_qty) AS qty, SUM(mrl.return_qty) FILTER (WHERE mr.auto_consumption_id IS NOT NULL) AS auto_qty
        FROM production.material_return_line mrl JOIN production.material_return mr ON mr.material_return_id = mrl.material_return_id
       WHERE ${workOrderIs(Prisma.sql`mrl.work_order_id`, ids)} AND mr.status_code = 'RECEIVED'
       GROUP BY mrl.work_order_id, mrl.lot_id`.then((rows) => byWorkOrder(rows, (row) => row)),
    db.work_order_close_adjustment.findMany({
      where: { work_order_id: { in: ids }, cancelled_at: null }, select: { work_order_id: true, lot_id: true, kind_code: true, qty: true },
    }).then((rows) => byWorkOrder(rows, (row) => row)),
    receivedTransfersMany(db, ids),
    db.material_purge.groupBy({ by: ['work_order_id', 'lot_id'], where: { work_order_id: { in: ids }, cancelled_at: null }, _sum: { purge_qty: true } })
      .then((rows) => byWorkOrder(rows, (row) => row)),
    openPreInputDefects(db, ids),
  ]);
  const sources = orders.map((order) => {
    const id = order.work_order_id;
    const lines = [...(issues.get(id) ?? []), ...(inProcess.get(id) ?? [])].filter((row) => row.lotTypeCode !== WIP_LOT_TYPE);
    return {
      order, today: localDate(new Date(), order.production_plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh'),
      issues: lines, returns: returns.get(id) ?? [], adjustments: adjustments.get(id) ?? [], received: received.get(id) ?? [], purges: purges.get(id) ?? [],
    };
  });
  // 출고 단위가 LOT 단위와 다른 줄이 있을 때만 환산표를 읽는다.
  const mixed = sources.map(({ today, issues }) => ({ today, itemIds: issues.filter((row) => row.uomId !== row.lotUomId).map((row) => row.itemId) }));
  const tables = await stockTablesByDay(db, mixed.filter((row) => row.itemIds.length > 0));
  const tallied = sources.map((source) => {
    const table = tables.get(source.today);
    return { order: source.order, ...tallyLots(source, table === undefined ? null : converter(table)) };
  });
  const lotIds = [...new Set(tallied.flatMap(({ tallies }) => [...tallies.keys()]))];
  const [scans, info] = await Promise.all([lastScans(db, ids, lotIds), lotNames(db, lotIds)]);
  return new Map(tallied.map(({ order, tallies, lastIssued }) => {
    const lastScanned = new Map((scans.get(order.work_order_id) ?? []).map((row) => [row.lot_id, row.at]));
    const lots = [...tallies].flatMap(([lotId, tally]): IssuedLot[] => {
      const row = info.get(lotId);
      if (row === undefined) return [];
      const lastScannedAt = lastScanned.get(lotId) ?? null;
      return [{
        lotId, lotNo: row.lot_no, itemId: row.item.item_id, itemCode: row.item.item_code, itemName: row.item.item_name, lotTypeCode: row.lot_type_code,
        uomId: row.uom.uom_id, uomCode: row.uom.uom_code, tally: { ...tally, openDefect: openDefect(order.work_order_id, lotId), scanned: lastScannedAt !== null }, lastIssuedAt: lastIssued.get(lotId) ?? null, lastScannedAt,
      }];
    });
    // 나중에 나간 LOT 이 위(US2-1) — 채움으로만 들어온 LOT 은 맨 아래.
    lots.sort((a, b) => (b.lastIssuedAt?.getTime() ?? -1) - (a.lastIssuedAt?.getTime() ?? -1) || (a.lotId < b.lotId ? 1 : -1));
    // 취소된 W/O 는 쓴 자재가 없다 — 나간 양이 모두 반납·이관·폐기됐는지만 보고, 투입 확인은 없다(사용자 결정 2026-12-20).
    const cancelled = order.status_code === 'CANCELLED';
    const trackingSystem = isTrackingWorkOrder(order);
    return [order.work_order_id, {
      workOrderId: order.work_order_id, inputScan: order.routing_operation.material_input_managed && !cancelled,
      reconcileTarget: (order.consumption_reconcile || cancelled) && !trackingSystem, trackingSystem, lots,
    }];
  }));
}

type ReturnRow = { work_order_id: bigint; lot_id: bigint; qty: Prisma.Decimal; auto_qty: Prisma.Decimal | null };
interface LotSources {
  issues: WorkOrderIssueLine[];
  returns: ReturnRow[];
  adjustments: { lot_id: bigint; kind_code: string; qty: Prisma.Decimal | null }[];
  received: ReceivedTransfer[];
  purges: { lot_id: bigint; _sum: { purge_qty: Prisma.Decimal | null } }[];
}

/** W/O 하나의 LOT 마다 셈 — 투입 스캔 여부만 뒤에 붙는다. */
function tallyLots(sources: LotSources, convert: Convert | null): { tallies: Map<bigint, LotTally>; lastIssued: Map<bigint, Date> } {
  const tallies = new Map<bigint, LotTally>();
  const lastIssued = new Map<bigint, Date>();
  const of = (lotId: bigint) => tallies.get(lotId) ?? tallies.set(lotId, blank()).get(lotId) as LotTally;
  for (const row of sources.issues) {
    const qty = row.uomId === row.lotUomId || convert === null ? row.qty : convert(row.itemId, row.qty, row.uomId, row.lotUomId);
    const lot = of(row.lotId);
    // 단위를 바꿀 수 없는 출고 줄은 셀 수 없다 — 최종 마감 대조가 「환산 불가」로 막는다.
    if (qty !== null) lot.issued = lot.issued.plus(qty);
    lastIssued.set(row.lotId, row.issuedAt);
  }
  for (const row of sources.received) {
    of(row.lotId).transferredIn = of(row.lotId).transferredIn.plus(row.qty);
    const seen = lastIssued.get(row.lotId);
    if (seen === undefined || seen < row.at) lastIssued.set(row.lotId, row.at);
  }
  for (const row of sources.returns) {
    if (tallies.has(row.lot_id)) Object.assign(of(row.lot_id), { warehouseReturn: new Prisma.Decimal(row.qty), autoReturned: new Prisma.Decimal(row.auto_qty ?? 0) });
  }
  // 퍼지는 출고·넘김으로 가진 LOT 에만 선다(등록이 막는다) — 가진 것이 없는 LOT 에 줄을 새로 만들지 않는다.
  for (const row of sources.purges) if (tallies.has(row.lot_id)) of(row.lot_id).purged = row._sum.purge_qty ?? ZERO;
  for (const row of sources.adjustments) {
    const lot = of(row.lot_id);
    const qty = row.qty ?? ZERO;
    if (row.kind_code === ADJUSTMENT_KIND.FIELD_RETURN) lot.fieldReturn = lot.fieldReturn.plus(qty);
    else if (row.kind_code === ADJUSTMENT_KIND.SCRAP) lot.scrapped = lot.scrapped.plus(qty);
    else if (row.kind_code === ADJUSTMENT_KIND.FILL) lot.filled = lot.filled.plus(qty);
    else if (row.kind_code === ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN) lot.stockReturn = lot.stockReturn.plus(qty);
    else if (row.kind_code === ADJUSTMENT_KIND.TRANSFER) lot.transferredOut = lot.transferredOut.plus(qty);
    else lot.confirmed = true;
  }
  return { tallies, lastIssued };
}

async function lastScans(db: Db, workOrderIds: readonly bigint[], lotIds: bigint[]) {
  if (lotIds.length === 0) return new Map<bigint, { lot_id: bigint; at: Date }[]>();
  return byWorkOrder(await db.$queryRaw<{ work_order_id: bigint; lot_id: bigint; at: Date }[]>`
    SELECT mc.work_order_id, mc.lot_id, MAX(mc.occurred_at) AS at FROM production.material_consumption mc
     WHERE ${workOrderIs(Prisma.sql`mc.work_order_id`, workOrderIds)} AND mc.lot_id = ANY(${lotIds}::bigint[]) AND ${LIVE}
     GROUP BY mc.work_order_id, mc.lot_id`, (row) => row);
}

async function lotNames(db: Db, lotIds: bigint[]) {
  return new Map((await db.lot.findMany({
    where: { lot_id: { in: lotIds } },
    select: { lot_id: true, lot_no: true, lot_type_code: true, item: { select: { item_id: true, item_code: true, item_name: true } }, uom: { select: { uom_id: true, uom_code: true } } },
  })).map((row) => [row.lot_id, row]));
}

export interface ReceivedTransfer { id: bigint; lotId: bigint; itemId: bigint; qty: Prisma.Decimal; at: Date }

/** 그 W/O 가 넘겨받은 것(취소 안 된 넘김) — 등록 순서. 수량은 LOT 재고 단위다. */
export async function receivedTransfers(db: Db, workOrderId: bigint): Promise<ReceivedTransfer[]> {
  return (await receivedTransfersMany(db, [workOrderId])).get(workOrderId) ?? [];
}

/** `receivedTransfers` 를 여러 W/O 에 한 번에 — 받은 것이 없는 W/O 는 빠진다. */
export async function receivedTransfersMany(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, ReceivedTransfer[]>> {
  const rows = await db.work_order_close_adjustment.findMany({
    where: { to_work_order_id: { in: [...workOrderIds] }, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null },
    orderBy: { work_order_close_adjustment_id: 'asc' },
    select: { work_order_close_adjustment_id: true, to_work_order_id: true, lot_id: true, item_id: true, qty: true, created_at: true },
  });
  return byWorkOrder(rows.map((row) => ({ ...row, work_order_id: row.to_work_order_id as bigint })),
    (row) => ({ id: row.work_order_close_adjustment_id, lotId: row.lot_id, itemId: row.item_id, qty: row.qty ?? ZERO, at: row.created_at }));
}

/** 계약 `IssuedLotRow`. */
export interface IssuedLotRow {
  lotId: number;
  lotNo: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  lotTypeCode: string;
  uomId: number;
  uomCode: string;
  issuedQty: number;
  fieldReturnQty: number;
  warehouseReturnQty: number;
  returnedQty: number;
  scrappedQty: number;
  purgedQty: number;
  filledQty: number;
  transferredInQty: number;
  transferredOutQty: number;
  remainingQty: number;
  inputState: InputState;
  inputRequired: boolean;
  lastIssuedAt?: string;
  leftoverQty?: number;
  transferPlan?: { transferPlanId: number; toWorkOrderId: number; toWorkOrderNo: string; plannedQty: number };
  returnWarehouse?: { warehouseId: number; warehouseCode: string; warehouseName: string };
  productionLotReturnableQty?: number;
  returnDestinationDefault?: 'IN_PROCESS' | 'WAREHOUSE';
  /** 이관할 수 없는 까닭 — 보류(HELD) 또는 LOT 판정(DEFECTIVE·INSPECTION_PENDING·SCRAPPED). 정상 LOT 은 키가 없다. */
  transferBlockedReason?: string;
}

/** W/O 자재 화면(issued-lots)의 LOT 줄 — 남은 양은 쓸 수 있는 양이다(투입 전 불량을 뺀다 · omf-all-around#540). 최종 마감 미리보기는 실물 그대로 `issuedLotRow` 를 쓴다. */
export function usableLotRow(lot: IssuedLot, facts: Pick<IssuedLotFacts, 'inputScan' | 'reconcileTarget'>, leftover?: Prisma.Decimal): IssuedLotRow {
  return { ...issuedLotRow(lot, facts, leftover), remainingQty: usableQty(lot.tally).toNumber() };
}

/** `leftover` 는 issued-lots 만 싣는다(`leftover.ts`) — 최종 마감 미리보기의 LOT 줄에는 없다. */
export function issuedLotRow(lot: IssuedLot, facts: Pick<IssuedLotFacts, 'inputScan' | 'reconcileTarget'>, leftover?: Prisma.Decimal): IssuedLotRow {
  const t = lot.tally;
  return {
    lotId: Number(lot.lotId), lotNo: lot.lotNo, itemId: Number(lot.itemId), itemCode: lot.itemCode, itemName: lot.itemName,
    lotTypeCode: lot.lotTypeCode, uomId: Number(lot.uomId), uomCode: lot.uomCode,
    issuedQty: t.issued.toNumber(), fieldReturnQty: t.fieldReturn.toNumber(), warehouseReturnQty: t.warehouseReturn.toNumber(),
    returnedQty: reflectedReturn(t).toNumber(), scrappedQty: t.scrapped.toNumber(), purgedQty: (t.purged ?? ZERO).toNumber(), filledQty: t.filled.toNumber(),
    transferredInQty: t.transferredIn.toNumber(), transferredOutQty: t.transferredOut.toNumber(),
    remainingQty: remainingQty(t).toNumber(), inputState: inputStateOf(t), inputRequired: inputRequired(t, facts),
    ...(lot.lastIssuedAt === null ? {} : { lastIssuedAt: lot.lastIssuedAt.toISOString() }),
    ...(leftover === undefined ? {} : { leftoverQty: leftover.toNumber() }),
  };
}
