import { Prisma } from '@prisma/client';

import { LOT_SPLIT_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { inboundLineOfLot, receivableQtyOf } from '../goods-receipt/lot-receivable';
import { MaterialLotPutAwayView, boxesOf } from './put-aways';
import { showsOnTerminal, terminalWarehouseFacts } from './terminal-warehouse-fit';

/**
 * 「적치 대기」 자재 관리 LOT(피처 009 research R-3) — 목록·LOT 확인·적치 쓰기·배지가 이 판정 하나를 쓴다.
 * 조건: 입하에서 온 LOT · 단말 공장 · (a) 입하 LOT 마감(또는 입하 LOT 없음 — 이전 흐름) · (b) 정상/불량 ·
 * (c)(d) 아직 적치하지 않은 양이 남음(일부만 적치한 LOT 은 남은 양으로 계속 나온다) · (e) PENDING 적치 지시 없음 · (f) 입하 문서가 취소되지 않음. 저장하지 않고 계산한다.
 */
export type PendingReason = 'RECEIVING' | 'INSPECTION' | 'ALREADY_PUT_AWAY' | 'HAS_TASK' | 'DISPOSED' | 'OTHER_PLANT' | 'NOT_INBOUND' | 'INBOUND_CANCELLED';

export const PENDING_REASON_MESSAGES: Readonly<Record<PendingReason, string>> = {
  RECEIVING: '입하 마감 전인 LOT 입니다.',
  INSPECTION: 'IQC 판정 전(검사 대기·보류)인 LOT 입니다.',
  ALREADY_PUT_AWAY: '이미 적치된 LOT 입니다.',
  HAS_TASK: '적치 지시가 있는 LOT 입니다 — 적치 지시로 완료합니다.',
  DISPOSED: '처분된 LOT 입니다.',
  OTHER_PLANT: '다른 공장 LOT 입니다.',
  NOT_INBOUND: '구매 입하 LOT 이 아닙니다.',
  INBOUND_CANCELLED: '취소된 입하의 LOT 입니다.',
};

const INBOUND_LOT_SOURCE = 'INBOUND_RECEIPT_LINE';
const PUTTABLE_STATUSES = ['NORMAL', 'DEFECTIVE'];
const INSPECTION_STATUS = 'INSPECTION_PENDING';
/** 취소되지 않은 입고 — 취소 요청 중이어도 입고가 살아 있다(지금 입고 처리 화면과 같다). */
const LIVE_RECEIPT_STATUSES = ['POSTED', 'CANCEL_REQUESTED'];

export interface PendingLotFacts {
  lotId: bigint; lotNo: string; plantId: bigint; itemId: bigint; itemCode: string; itemName: string; itemTypeCode: string; uomId: bigint; uomCode: string;
  statusCode: string;
  inboundLineId: bigint | null;
  inboundCancelled: boolean;
  inboundLot: { inboundLotId: bigint; inboundLotNo: string; statusCode: string; closedAt: Date | null } | null;
  supplierName: string | null;
  lotQty: Prisma.Decimal;
  box: { box_count: number | null; qty_per_box: Prisma.Decimal | null };
  /** 남은 양. */
  receivableQty: Prisma.Decimal;
  liveReceipt: { goodsReceiptLineId: bigint } | null;
  pendingTaskIds: bigint[];
}

/** 숨김 이유 — 없으면 적치 대기다. `plantId` 가 `null` 이면(공장을 주지 않은 세션) LOT 의 공장을 그대로 본다. */
export function pendingReasonOf(facts: PendingLotFacts, plantId: bigint | null): PendingReason | null {
  if (facts.inboundLineId === null) return 'NOT_INBOUND';
  if (plantId !== null && facts.plantId !== plantId) return 'OTHER_PLANT';
  if (facts.inboundCancelled) return 'INBOUND_CANCELLED';
  if (facts.pendingTaskIds.length > 0) return 'HAS_TASK';
  if (facts.liveReceipt !== null && facts.receivableQty.lessThanOrEqualTo(0)) return 'ALREADY_PUT_AWAY';
  if (facts.inboundLot?.statusCode === 'RECEIVING') return 'RECEIVING';
  if (facts.statusCode === INSPECTION_STATUS) return 'INSPECTION';
  if (facts.inboundLot !== null && facts.inboundLot.statusCode !== 'RECEIVED') return 'DISPOSED';
  if (!PUTTABLE_STATUSES.includes(facts.statusCode) || facts.receivableQty.lessThanOrEqualTo(0)) return 'DISPOSED';
  return null;
}

type Db = Pick<PrismaService, 'lot' | 'goods_receipt_line' | 'inventory_transaction_line' | 'putaway_task' | 'inbound_receipt_line'>;

/** LOT 마다 판정 재료. 없는 LOT 은 빠진다. `supplier: false`(개수만 셀 때)면 공급사 이름을 찾지 않아 `supplierName` 이 비었을 수 있다. */
export async function pendingLotFacts(db: Db, lotIds: readonly bigint[], { supplier = true } = {}): Promise<Map<bigint, PendingLotFacts>> {
  if (lotIds.length === 0) return new Map();
  const ids = [...new Set(lotIds)];
  const [lots, receivable, receipts, tasks] = await Promise.all([
    db.lot.findMany({
      where: { lot_id: { in: ids } },
      select: {
        lot_id: true, lot_no: true, plant_id: true, item_id: true, uom_id: true, status_code: true, source_type_code: true, source_id: true,
        initial_qty: true, box_count: true, qty_per_box: true,
        item: { select: { item_code: true, item_name: true, item_type_code: true } }, uom: { select: { uom_code: true } },
        inbound_lot: { select: { inbound_lot_id: true, inbound_lot_no: true, status_code: true, received_closed_at: true, supplier: { select: { partner_name: true } } } },
      },
    }),
    receivableQtyOf(db, ids),
    db.goods_receipt_line.findMany({
      where: { lot_id: { in: ids }, goods_receipt: { status_code: { in: LIVE_RECEIPT_STATUSES } } },
      select: { lot_id: true, goods_receipt_line_id: true },
      orderBy: { goods_receipt_line_id: 'desc' },
    }),
    db.putaway_task.findMany({ where: { lot_id: { in: ids }, status_code: 'PENDING' }, select: { lot_id: true, putaway_task_id: true } }),
  ]);
  const result = new Map<bigint, PendingLotFacts>();
  for (const lot of lots) {
    const inboundLineId = lot.source_type_code === INBOUND_LOT_SOURCE
      ? lot.source_id
      : lot.source_type_code === LOT_SPLIT_SOURCE ? await inboundLineOfLot(db, lot.lot_id) : null;
    const receipt = receipts.find((row) => row.lot_id === lot.lot_id);
    result.set(lot.lot_id, {
      lotId: lot.lot_id, lotNo: lot.lot_no, plantId: lot.plant_id, itemId: lot.item_id, itemCode: lot.item.item_code, itemName: lot.item.item_name, itemTypeCode: lot.item.item_type_code,
      uomId: lot.uom_id, uomCode: lot.uom.uom_code, statusCode: lot.status_code, inboundLineId, inboundCancelled: false,
      inboundLot: lot.inbound_lot === null ? null : {
        inboundLotId: lot.inbound_lot.inbound_lot_id, inboundLotNo: lot.inbound_lot.inbound_lot_no,
        statusCode: lot.inbound_lot.status_code, closedAt: lot.inbound_lot.received_closed_at,
      },
      supplierName: lot.inbound_lot?.supplier.partner_name ?? (inboundLineId === null || !supplier ? null : await supplierOfLine(db, inboundLineId)),
      lotQty: lot.initial_qty, box: lot,
      receivableQty: receivable.get(lot.lot_id) ?? new Prisma.Decimal(0),
      liveReceipt: receipt === undefined ? null : { goodsReceiptLineId: receipt.goods_receipt_line_id },
      pendingTaskIds: tasks.filter((task) => task.lot_id === lot.lot_id).map((task) => task.putaway_task_id),
    });
  }
  const lineIds = [...result.values()].flatMap((facts) => (facts.inboundLineId === null ? [] : [facts.inboundLineId]));
  if (lineIds.length === 0) return result;
  const cancelled = new Set((await db.inbound_receipt_line.findMany({
    where: { inbound_receipt_line_id: { in: lineIds }, inbound_receipt: { status_code: 'CANCELLED' } }, select: { inbound_receipt_line_id: true },
  })).map((line) => line.inbound_receipt_line_id));
  for (const facts of result.values()) facts.inboundCancelled = facts.inboundLineId !== null && cancelled.has(facts.inboundLineId);
  return result;
}

async function supplierOfLine(db: Pick<PrismaService, 'inbound_receipt_line'>, inboundLineId: bigint): Promise<string | null> {
  const line = await db.inbound_receipt_line.findUnique({
    where: { inbound_receipt_line_id: inboundLineId }, select: { inbound_receipt: { select: { partner: { select: { partner_name: true } } } } },
  });
  return line?.inbound_receipt.partner.partner_name ?? null;
}

type PlantDb = Db & Pick<PrismaService, 'warehouse' | 'location' | 'location_item' | '$queryRaw'>;
type PlantFilter = { lotId?: bigint; warehouseId?: bigint | null; q?: string };

/**
 * 공장의 적치 대기 LOT — 후보를 SQL 로 좁힌 뒤(입하에서 옴·정상/불량·입하 LOT 마감·입고·지시 없음) 같은 판정으로 거른다.
 * `warehouseId`(창고가 정해진 단말)가 있으면 그 창고에 둘 LOT 만 남긴다 — `showsOnTerminal`. 목록과 배지가 같이 부른다.
 * 정렬: 입하 마감 오래된 순(이전 흐름 LOT 먼저) → 입하 LOT 번호 → LOT 번호.
 */
export async function pendingLotsOfPlant(db: PlantDb, plantId: bigint, filter: PlantFilter = {}): Promise<PendingLotFacts[]> {
  return (await unsortedPendingLots(db, plantId, filter, true))
    .sort((a, b) => compare(a.inboundLot?.closedAt?.getTime() ?? 0, b.inboundLot?.closedAt?.getTime() ?? 0)
      || compare(a.inboundLot?.inboundLotNo ?? '', b.inboundLot?.inboundLotNo ?? '')
      || compare(a.lotNo, b.lotNo));
}

/** 배지(단말 작업 수)가 1분마다 센다 — 목록과 같은 판정이고, 공급사 찾기와 정렬만 건너뛴다. */
export async function pendingLotCountOfPlant(db: PlantDb, plantId: bigint, warehouseId: bigint | null): Promise<number> {
  return (await unsortedPendingLots(db, plantId, { warehouseId }, false)).length;
}

async function unsortedPendingLots(db: PlantDb, plantId: bigint, { lotId, warehouseId, q }: PlantFilter, supplier: boolean): Promise<PendingLotFacts[]> {
  const needle = q?.trim() ? `%${q.trim()}%` : null;
  const candidates = await pendingCandidateIds(db, plantId, ['RECEIVED'], Prisma.sql`
    l.status_code = ANY(${PUTTABLE_STATUSES}::text[])
    ${lotId === undefined ? Prisma.empty : Prisma.sql`AND l.lot_id = ${lotId}`}
    ${needle === null ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM mdm.item i WHERE i.item_id = l.item_id AND (i.item_code ILIKE ${needle} OR i.item_name ILIKE ${needle}))`}`);
  const facts = await pendingLotFacts(db, candidates, { supplier });
  const pending = [...facts.values()].filter((row) => pendingReasonOf(row, plantId) === null);
  return warehouseId == null ? pending : onTerminalWarehouse(db, plantId, warehouseId, pending);
}

/**
 * 입하에서 왔고 다 입고하지 않았고 적치 지시가 없는 LOT 가운데 `where`(`l` = LOT)에 맞는 것. 입하 LOT 이 있으면 그 상태가 `inboundStatuses` 여야 한다.
 *
 * LOT 이 아니라 «아직 안 끝난 입하 LOT» 에서 찾기 시작한다 — 끝난 입하의 LOT 까지 훑으면 쌓인 만큼 느려진다. 입하 LOT 이 없는 이전
 * 흐름 LOT 은 부분 색인 `ix_lot_legacy_inbound` 로 찾으며, 그 색인을 타려면 원천 값이 바인드 변수가 아니라 SQL 글자여야 한다.
 * 입고한 양은 후보마다 `ix_goods_receipt_line_lot` 로 더한다. 조인으로 바꾸면 플래너가 입고 줄 전체를 해시로 읽는다(제품 입고까지
 * 쌓여 180일 치에 약 100만 줄 · 성능 #1395).
 */
export async function pendingCandidateIds(
  db: Pick<PrismaService, '$queryRaw'>, plantId: bigint, inboundStatuses: readonly string[], where: Prisma.Sql,
): Promise<bigint[]> {
  const narrow = Prisma.sql`l.plant_id = ${plantId} AND ${where}
       AND l.source_type_code IN (${Prisma.raw(`'${INBOUND_LOT_SOURCE}', '${LOT_SPLIT_SOURCE}'`)})
       AND l.initial_qty > (SELECT coalesce(sum(g.receipt_qty), 0) FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt r ON r.goods_receipt_id = g.goods_receipt_id
                        WHERE g.lot_id = l.lot_id AND r.status_code = ANY(${LIVE_RECEIPT_STATUSES}::text[]))
       AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id = l.lot_id AND t.status_code = 'PENDING')`;
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT l.lot_id FROM trace.inbound_lot il JOIN trace.lot l ON l.inbound_lot_id = il.inbound_lot_id
     WHERE il.status_code = ANY(${[...inboundStatuses]}::text[]) AND ${narrow}
    UNION ALL
    SELECT l.lot_id FROM trace.lot l WHERE l.inbound_lot_id IS NULL AND ${narrow}`;
  return rows.map((row) => row.lot_id);
}

async function onTerminalWarehouse(
  db: Parameters<typeof terminalWarehouseFacts>[0], plantId: bigint, warehouseId: bigint, rows: PendingLotFacts[],
): Promise<PendingLotFacts[]> {
  const fit = await terminalWarehouseFacts(db, plantId, rows.map((row) => row.itemId));
  return rows.filter((row) => showsOnTerminal({ itemId: row.itemId, itemTypeCode: row.itemTypeCode, defective: row.statusCode === 'DEFECTIVE' }, warehouseId, fit));
}

function compare<T extends number | string>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface PendingLotView {
  lotId: number; lotNo: string; itemId: number; itemCode: string; itemName: string; qty: number; uomCode: string;
  lotQty: number; boxCount: number | null; qtyPerBox: number | null; putAways: MaterialLotPutAwayView[];
  lotStatusCode: string; inboundLotId?: number; inboundLotNo?: string; supplierName?: string; inboundClosedAt?: string;
}

export function pendingLotView(facts: PendingLotFacts, putAways: MaterialLotPutAwayView[]): PendingLotView {
  return {
    lotId: Number(facts.lotId), lotNo: facts.lotNo, itemId: Number(facts.itemId), itemCode: facts.itemCode, itemName: facts.itemName,
    qty: facts.receivableQty.toNumber(), uomCode: facts.uomCode, lotStatusCode: facts.statusCode,
    lotQty: facts.lotQty.toNumber(), ...boxesOf(facts.receivableQty, facts.box), putAways,
    ...(facts.inboundLot === null ? {} : { inboundLotId: Number(facts.inboundLot.inboundLotId), inboundLotNo: facts.inboundLot.inboundLotNo }),
    ...(facts.supplierName === null ? {} : { supplierName: facts.supplierName }),
    ...(facts.inboundLot?.closedAt == null ? {} : { inboundClosedAt: facts.inboundLot.closedAt.toISOString() }),
  };
}
