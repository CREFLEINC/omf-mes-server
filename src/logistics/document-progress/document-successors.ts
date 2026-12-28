import { Prisma } from '@prisma/client';

import { INBOUND_RECEIPT_LINE_SOURCE } from '../../core/lot';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { DOCUMENT_TYPES, LogisticsDocumentType } from './document-type-registry';
import { ledgersAfterReceipts, ledgersOfLots } from './receipt-stock-moves';

/** `CD-DOCUMENT-SUCCESSOR-TYPE` 5값. */
export type DocumentSuccessorType =
  | 'GOODS_RECEIPT' | 'GOODS_ISSUE' | 'PICKING_ORDER' | 'INVENTORY_TRANSACTION' | 'MATERIAL_CONSUMPTION';

/** 계약 `DocumentSuccessor`. `screenId` 는 채울 자료가 없어 영구 생략이다(I-5.md R-12 ⓢ). */
export interface DocumentSuccessorRow {
  successorTypeCode: DocumentSuccessorType;
  successorId: bigint;
  successorNo: string;
  qty: number;
}

/**
 * 「이 문서가 만든 LOT」이 있는 유형. ⛔ `GOODS_ISSUE` 에는 LOT 축을 걸지 않는다 — 출고 라인의 LOT 은
 * 출고가 «만든» 것이 아니라 이미 있던 것이라, 세면 모든 출고가 영구히 취소 불가가 된다(I-5.md §4-2).
 */
const LOT_SOURCE_TYPES: readonly LogisticsDocumentType[] = ['INBOUND_RECEIPT', 'GOODS_RECEIPT'];

/** 문서 하류 세 표의 공통 조회 축 — `(source_document_type_code, source_document_id)`. */
type DownstreamWhere = { source_document_type_code: string; source_document_id: { in: bigint[] }; status_code?: { not: string } };

type Lots = ReadonlyMap<bigint, readonly bigint[]>;

/** 후속 한 갈래의 결과 — 문서마다 몇 건인가. 행은 상세만 읽는다. */
export interface SuccessorProbe { counts: Map<bigint, number>; rows: DocumentSuccessorRow[] }

const probeOf = (counts: readonly (readonly [bigint | null, number])[], rows: DocumentSuccessorRow[] = []): SuccessorProbe =>
  ({ counts: new Map(counts.flatMap(([id, count]) => (id === null ? [] : [[id, count] as const]))), rows });

export function successorRow(successorTypeCode: DocumentSuccessorType, successorId: bigint, successorNo: string, qtys: Prisma.Decimal[]): DocumentSuccessorRow {
  return { successorTypeCode, successorId, successorNo, qty: qtys.reduce((s, q) => s + Number(q), 0) };
}

/** 두 갈래 — 문서 하류 셋(9종 전건) + LOT 축 둘(입하·입고만). 행은 문서 하나일 때만 읽는다. */
export async function documentSuccessors(tx: Prisma.TransactionClient, typeCode: LogisticsDocumentType, ids: bigint[], lots: Lots, withRows: boolean): Promise<SuccessorProbe[]> {
  const receiptWhere = downstream(typeCode, ids, 'GOODS_RECEIPT');
  const issueWhere = downstream(typeCode, ids, 'GOODS_ISSUE');
  const pickingWhere = downstream(typeCode, ids, 'PICKING_ORDER');
  const by = { by: ['source_document_id' as const], _count: { _all: true as const } };
  const [receipts, issues, pickings, lotProbes, rows] = await Promise.all([
    tx.goods_receipt.groupBy({ ...by, where: receiptWhere }),
    tx.goods_issue.groupBy({ ...by, where: issueWhere }),
    tx.picking_order.groupBy({ ...by, where: pickingWhere }),
    lotAxis(tx, typeCode, ids, lots, withRows),
    withRows ? downstreamRows(tx, receiptWhere, issueWhere, pickingWhere) : [],
  ]);
  const counted = [receipts, issues, pickings].map((groups) => probeOf(groups.map((g) => [g.source_document_id, g._count._all])));
  return [...counted, probeOf([], rows), ...lotProbes];
}

async function downstreamRows(tx: Prisma.TransactionClient, receipt: DownstreamWhere, issue: DownstreamWhere, picking: DownstreamWhere): Promise<DocumentSuccessorRow[]> {
  const [receipts, issues, pickings] = await Promise.all([
    tx.goods_receipt.findMany({ where: receipt, select: { goods_receipt_id: true, goods_receipt_no: true, goods_receipt_line: { select: { receipt_qty: true } } } }),
    tx.goods_issue.findMany({ where: issue, select: { goods_issue_id: true, goods_issue_no: true, goods_issue_line: { select: { issue_qty: true } } } }),
    tx.picking_order.findMany({ where: picking, select: { picking_order_id: true, picking_order_no: true, picking_line: { select: { picked_qty: true } } } }),
  ]);
  return [
    ...receipts.map((r) => successorRow('GOODS_RECEIPT', r.goods_receipt_id, r.goods_receipt_no, r.goods_receipt_line.map((l) => l.receipt_qty))),
    ...issues.map((r) => successorRow('GOODS_ISSUE', r.goods_issue_id, r.goods_issue_no, r.goods_issue_line.map((l) => l.issue_qty))),
    ...pickings.map((r) => successorRow('PICKING_ORDER', r.picking_order_id, r.picking_order_no, r.picking_line.map((l) => l.picked_qty))),
  ];
}

/** 규칙 ② — 취소된 후속은 안 센다. 안 빼면 역순 취소가 영원히 안 풀린다(I-5.md §4-3). */
function downstream(typeCode: LogisticsDocumentType, ids: bigint[], successor: LogisticsDocumentType): DownstreamWhere {
  const { cancelledStatus } = DOCUMENT_TYPES[successor];
  return {
    source_document_type_code: typeCode,
    source_document_id: { in: ids },
    ...(cancelledStatus === null ? {} : { status_code: { not: cancelledStatus } }),
  };
}

// INVENTORY_TRANSACTION 은 LOT 축이다 — 계약 문자(문서 하류)대로면 언제나 0 (I-5.md §4-2 · 문의 034)
async function lotAxis(tx: Prisma.TransactionClient, typeCode: LogisticsDocumentType, ids: bigint[], lots: Lots, withRows: boolean): Promise<SuccessorProbe[]> {
  const lotIds = [...new Set([...lots.values()].flat())];
  if (lotIds.length === 0) return [];
  const receipt = typeCode === 'GOODS_RECEIPT';
  const moved = receipt ? await ledgersAfterReceipts(tx, ids) : await ledgersOfLots(tx, lots);
  const movedCount = new Map(moved.map((ledger) => [ledger.document_id, ledger.transaction_ids.length]));
  const usedLots = { lot_id: { in: lotIds }, ...COUNTED_CONSUMPTION };
  const consumed = new Map((await tx.material_consumption.groupBy({ by: ['lot_id'], where: usedLots, _count: { _all: true } }))
    .map((group) => [group.lot_id, group._count._all]));
  // 창고에 넣은 LOT 은 출고를 거쳐야 투입된다 — 움직인 원장이 없으면 투입은 재공에 남은 몫을 쓴 것이다.
  const counts = [...lots].map(([id, own]) => [
    id, receipt && !movedCount.has(id) ? 0 : [...new Set(own)].reduce((sum, lot) => sum + (consumed.get(lot) ?? 0), 0),
  ] as const);
  if (!withRows) return [probeOf([...movedCount]), probeOf(counts)];
  const [ledgers, consumptions] = await Promise.all([
    tx.inventory_transaction.findMany({
      where: { inventory_transaction_id: { in: moved.flatMap((ledger) => ledger.transaction_ids) } },
      select: { inventory_transaction_id: true, transaction_no: true, inventory_transaction_line: { where: { lot_id: { in: lotIds } }, select: { qty: true } } },
    }),
    counts.some(([, count]) => count > 0)
      ? tx.material_consumption.findMany({ where: usedLots, select: { material_consumption_id: true, consumption_no: true, input_qty: true } }) : [],
  ]);
  return [
    probeOf([...movedCount], ledgers.map((r) => successorRow('INVENTORY_TRANSACTION', r.inventory_transaction_id, r.transaction_no, r.inventory_transaction_line.map((l) => l.qty)))),
    probeOf(counts, consumptions.map((r) => successorRow('MATERIAL_CONSUMPTION', r.material_consumption_id, r.consumption_no, [r.input_qty]))),
  ];
}

/**
 * 「이 문서가 만든 LOT」 — 입고는 라인의 `lot_id`(NOT NULL). 입하는 `lotsOfInboundLines` 규칙: 라인 `lot_id` 가 있으면
 * 그것만, 비었으면 그 라인을 원천으로 한 자재 관리 LOT 전부(피처 005 — 줄 하나에 LOT 여럿).
 */
export async function lotsMadeBy(tx: Prisma.TransactionClient, typeCode: LogisticsDocumentType, ids: bigint[]): Promise<Map<bigint, bigint[]>> {
  const lots = new Map<bigint, bigint[]>();
  if (!LOT_SOURCE_TYPES.includes(typeCode)) return lots;
  const add = (id: bigint, lotId: bigint) => { const own = lots.get(id); if (own) own.push(lotId); else lots.set(id, [lotId]); };
  if (typeCode !== 'INBOUND_RECEIPT') {
    const lines = await tx.goods_receipt_line.findMany({ where: { goods_receipt_id: { in: ids } }, select: { goods_receipt_id: true, lot_id: true } });
    for (const line of lines) add(line.goods_receipt_id, line.lot_id);
    return lots;
  }
  const lines = await tx.inbound_receipt_line.findMany({
    where: { inbound_receipt_id: { in: ids } }, select: { inbound_receipt_id: true, inbound_receipt_line_id: true, lot_id: true },
  });
  const sourced = new Map<bigint, bigint>();
  for (const line of lines) {
    if (line.lot_id === null) sourced.set(line.inbound_receipt_line_id, line.inbound_receipt_id);
    else add(line.inbound_receipt_id, line.lot_id);
  }
  if (sourced.size === 0) return lots;
  const made = await tx.lot.findMany({
    where: { source_type_code: INBOUND_RECEIPT_LINE_SOURCE, source_id: { in: [...sourced.keys()] } }, select: { lot_id: true, source_id: true },
  });
  for (const lot of made) add(sourced.get(lot.source_id) as bigint, lot.lot_id);
  return lots;
}
