import { Prisma } from '@prisma/client';

import { InboundLotAutoFinalizeView, inboundLotAutoFinalizeViews } from './inbound-lot-auto-finalize-status';
import { isCustomsMissing } from './inbound-lot-customs';
import { FinalizeBlocker, LotProgress, finalizeFactsOf } from './inbound-lot-finalizable';
import { openPoKeyOf, openPoQtyByKey } from './inbound-lot-open-po';
import { onlyOpenReceiptBlocks, reopenStatesOf } from './inbound-lot-reopenable';
import { replacementLinksOf, withoutPoQtyOf } from './inbound-lot-replacement';
import { returnedQtyByInboundLot } from './inbound-lot-return';

/** 계약 `InboundLotIqcSummary`. */
export interface InboundLotIqcView {
  requestId: number;
  requestNo: string | null;
  statusCode: string;
  overallJudgmentCode: string | null;
}

/** 계약 `InboundLotPoAllocation`. */
export interface InboundLotPoAllocationView {
  purchaseOrderLineId: number;
  purchaseOrderNo: string;
  lineNo: number;
  orderDate: string;
  erpPurchaseOrderNo: string | null;
  qty: number;
  excessQty: number;
}

/** 계약 `InboundLotCustomsMissingLine` — 배정된 외자 P/O 라인 중 통관번호가 빈 라인. */
export interface InboundLotCustomsMissingLineView {
  purchaseOrderLineId: number;
  erpPurchaseOrderNo: string;
  lineNo: number;
  itemCode: string;
  itemName: string;
}

/** 계약 `InboundLot` — 입하 LOT 한 행. */
/** 계약 `InboundLotReplacement`. */
export interface InboundLotReplacementView {
  goodsIssueId: number;
  goodsIssueNo: string;
  returnPlanCode: string | null;
  nonconformanceId: number | null;
  nonconformanceNo: string | null;
  qty: number;
  auto: boolean;
  withoutPo: boolean;
}

export interface InboundLotView {
  inboundLotId: number;
  inboundLotNo: string;
  plantId: number;
  supplierId: number;
  supplierCode: string;
  supplierName: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  statusCode: string;
  receivingDate: string;
  inboundReceiptNo: string | null;
  lotCount: number;
  receivedQty: number;
  goodsReceivedQty: number;
  poAllocations: InboundLotPoAllocationView[];
  unallocatedQty: number;
  /** 반품 처분으로 공급사에 돌려보낸 수량 — ERP 구매입고로 가지 않아 배정에서 뺀다. */
  returnedQty: number;
  /** 이 입하가 「지난번 반품의 교환품」인 수량들 — 입하 마감이 자동으로 붙이고 입고 마감 화면에서 고친다. */
  replacements: InboundLotReplacementView[];
  /** 같은 공장·공급사·품목·단위의 열린 발주 남은 한도 합(omf-all-around#494 S-3) — PDA 가 받은 양과 견줘 발주 초과를 보인다. */
  openPoQty: number;
  iqc: InboundLotIqcView | null;
  inspectionRequired: boolean;
  /** 검사 불필요로 받았고 마감하면 IQC 가 「검사 생략」으로 남는가(G2 L15) — 검사 필요면 false. */
  iqcDefaultSkipApplies: boolean;
  firstRegisteredAt: string | null;
  receivedClosedAt: string | null;
  closedAutomatically: boolean;
  finalizedAt: string | null;
  finalizedByName: string | null;
  /** 시스템이 최종 마감했다(client#3172) — 사람이 없다. */
  finalizedAutomatically: boolean;
  reopenable: boolean;
  reopenReasonCode: string | null;
  reopenBlockerCode: 'OPEN_RECEIPT_EXISTS' | null;
  openInboundLotNo: string | null;
  reopened: boolean;
  finalizable: boolean;
  finalizeBlockers: FinalizeBlocker[];
  /** 저장된 값만 본다 — 최종 마감 때 ERP 에 묻고 하나면 적으므로 `finalizable` 에는 넣지 않는다(사용자 결정 2026-12-14). */
  customsMissing: InboundLotCustomsMissingLineView[];
  lotProgress: LotProgress;
  /** 자동 최종 마감 상태 — `finalizable` 인 행만, 나머지는 null. */
  autoFinalize: InboundLotAutoFinalizeView | null;
  /** 사람이 확인한 P/O 없는 수량 — 지금 `unallocatedQty` 와 다르면 확인이 풀린 것이다. */
  unallocatedConfirmed: { qty: number; confirmedAt: string; confirmedByName: string | null } | null;
  erpSendModeCode: string;
  versionNo: number;
}

const INBOUND_LOT_SELECT = {
  inbound_lot_id: true, inbound_lot_no: true, plant_id: true, supplier_id: true, item_id: true, uom_id: true, status_code: true,
  receiving_date: true, received_closed_at: true, closed_automatically: true, finalized_at: true, finalized_by: true,
  erp_send_mode_code: true, version_no: true, unallocated_confirmed_qty: true, unallocated_confirmed_at: true, unallocated_confirmed_by: true,
  supplier: { select: { partner_code: true, partner_name: true } },
  item: { select: { item_code: true, item_name: true } },
  plant: { select: { timezone_code: true } },
  uom: { select: { uom_code: true } },
  inbound_receipt_line: {
    select: {
      received_qty: true, inspection_required: true,
      inbound_receipt: { select: { inbound_receipt_no: true } },
      inbound_receipt_po_allocation: {
        select: {
          purchase_order_line_id: true, allocated_qty: true,
          purchase_order_line: {
            select: {
              line_no: true, ordered_qty: true, received_qty: true, erp_customs_clearance_no: true,
              purchase_order: { select: { purchase_order_no: true, order_date: true, erp_purchase_order_no: true, erp_order_type_code: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.inbound_lotSelect;

type Db = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/** 입하 LOT 행들 — 순서는 `orderBy` 그대로. 집계(LOT 수·입고 합·IQC·첫 등록)는 한 번에 모아 읽는다. */
export async function loadInboundLotViews(
  db: Db,
  where: Prisma.inbound_lotWhereInput,
  page: { orderBy?: Prisma.inbound_lotOrderByWithRelationInput[]; skip?: number; take?: number } = {},
): Promise<InboundLotView[]> {
  const rows = await db.inbound_lot.findMany({ where, select: INBOUND_LOT_SELECT, ...page });
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.inbound_lot_id);
  const userIds = [...new Set(rows.flatMap((row) => [row.finalized_by, row.unallocated_confirmed_by]).filter((id) => id !== null))];
  const keyOf = (row: (typeof rows)[number]) => ({ plantId: row.plant_id, supplierId: row.supplier_id, itemId: row.item_id, uomId: row.uom_id });
  const [counts, received, requests, firsts, reopenedEvents, reopenStates, finalizeFacts, users, openPo] = await Promise.all([
    db.lot.groupBy({ by: ['inbound_lot_id'], where: { inbound_lot_id: { in: ids } }, _count: { _all: true } }),
    db.$queryRaw<{ inbound_lot_id: bigint; qty: Prisma.Decimal }[]>`
      SELECT l.inbound_lot_id, sum(grl.receipt_qty) AS qty
        FROM logistics.goods_receipt_line grl
        JOIN logistics.goods_receipt gr ON gr.goods_receipt_id = grl.goods_receipt_id
        JOIN trace.lot l ON l.lot_id = grl.lot_id
       WHERE l.inbound_lot_id IN (${Prisma.join(ids)}) AND gr.status_code <> 'CANCELLED'
       GROUP BY l.inbound_lot_id`,
    db.inspection_request.findMany({
      // 입하 LOT 의 «현재» 요청 — 마감 취소로 CANCELLED 가 된 옛 요청은 뺀다.
      where: { inbound_lot_id: { in: ids }, inspection_type_code: 'IQC', status_code: { not: 'CANCELLED' } },
      select: { inbound_lot_id: true, inspection_request_id: true, inspection_request_no: true, status_code: true, overall_judgment_code: true },
      orderBy: { inspection_request_id: 'asc' },
    }),
    db.inbound_lot_event.groupBy({
      by: ['inbound_lot_id'], where: { inbound_lot_id: { in: ids }, event_type_code: 'LOTS_REGISTERED' }, _min: { occurred_at: true },
    }),
    db.inbound_lot_event.findMany({
      where: { inbound_lot_id: { in: ids }, event_type_code: 'RECEIPT_REOPENED' }, select: { inbound_lot_id: true }, distinct: ['inbound_lot_id'],
    }),
    reopenStatesOf(db, ids),
    // 입하 중은 입고·처분 전이라 판정할 것이 없다 — PDA 받기 응답마다 도는 길이라 건너뛴다(진행 0·막힘 없음).
    finalizeFactsOf(db, rows.filter((row) => row.status_code !== 'RECEIVING').map((row) => row.inbound_lot_id)),
    userIds.length === 0 ? [] : db.app_user.findMany({ where: { app_user_id: { in: userIds } }, select: { app_user_id: true, user_name: true } }),
    openPoQtyByKey(db, rows.map(keyOf)),
  ]);
  const userName = new Map(users.map((user) => [user.app_user_id, user.user_name]));
  const reopened = new Set(reopenedEvents.map((row) => row.inbound_lot_id));
  const countOf = new Map(counts.map((row) => [row.inbound_lot_id, row._count._all]));
  const receivedOf = new Map(received.map((row) => [row.inbound_lot_id, Number(row.qty)]));
  const iqcOf = new Map(requests.map((row) => [row.inbound_lot_id, row]));
  const firstOf = new Map(firsts.map((row) => [row.inbound_lot_id, row._min.occurred_at]));
  const autoFinalizeOf = await inboundLotAutoFinalizeViews(db, [...finalizeFacts].filter(([, facts]) => facts.state.finalizable).map(([id]) => id));
  const returnedOf = await returnedQtyByInboundLot(db, ids);
  const replacementsOf = new Map<bigint, Awaited<ReturnType<typeof replacementLinksOf>>>();
  for (const link of await replacementLinksOf(db, ids)) replacementsOf.set(link.inboundLotId, [...(replacementsOf.get(link.inboundLotId) ?? []), link]);
  return rows.map((row) => {
    const line = row.inbound_receipt_line;
    const returned = returnedOf.get(row.inbound_lot_id) ?? ZERO;
    const replacements = replacementsOf.get(row.inbound_lot_id) ?? [];
    const allocated = line.inbound_receipt_po_allocation.reduce((sum, allocation) => sum.plus(allocation.allocated_qty), ZERO);
    const iqc = iqcOf.get(row.inbound_lot_id);
    const reopen = reopenStates.get(row.inbound_lot_id);
    const openBlocked = reopen !== undefined && onlyOpenReceiptBlocks(reopen.blockers);
    const finalize = finalizeFacts.get(row.inbound_lot_id)?.state;
    return {
      inboundLotId: Number(row.inbound_lot_id), inboundLotNo: row.inbound_lot_no, plantId: Number(row.plant_id),
      supplierId: Number(row.supplier_id), supplierCode: row.supplier.partner_code, supplierName: row.supplier.partner_name,
      itemId: Number(row.item_id), itemCode: row.item.item_code, itemName: row.item.item_name, uomCode: row.uom.uom_code,
      statusCode: row.status_code, receivingDate: row.receiving_date.toISOString().slice(0, 10),
      inboundReceiptNo: line.inbound_receipt.inbound_receipt_no,
      lotCount: countOf.get(row.inbound_lot_id) ?? 0,
      receivedQty: Number(line.received_qty),
      goodsReceivedQty: receivedOf.get(row.inbound_lot_id) ?? 0,
      poAllocations: line.inbound_receipt_po_allocation.map(allocationView).sort(byOrderAge),
      // 반품해 나간 수량은 「P/O 없음」이 아니다 — 배정할 수 있는데 안 한 수량만 남긴다.
      unallocatedQty: Number(line.received_qty.minus(returned).minus(withoutPoQtyOf(replacements)).minus(allocated)),
      returnedQty: Number(returned),
      replacements: replacements.map((link) => ({
        goodsIssueId: Number(link.goodsIssueId), goodsIssueNo: link.goodsIssueNo, returnPlanCode: link.returnPlanCode,
        nonconformanceId: link.nonconformanceId === null ? null : Number(link.nonconformanceId), nonconformanceNo: link.nonconformanceNo,
        qty: Number(link.qty), auto: link.auto, withoutPo: link.withoutPo,
      })),
      openPoQty: openPo.get(openPoKeyOf(keyOf(row))) ?? 0,
      iqc: iqc === undefined ? null : {
        requestId: Number(iqc.inspection_request_id), requestNo: iqc.inspection_request_no,
        statusCode: iqc.status_code, overallJudgmentCode: iqc.overall_judgment_code,
      },
      inspectionRequired: line.inspection_required,
      // 검사 불필요 입하 LOT 은 마감하면 언제나 「검사 생략」이 남는다(omf-all-around#366).
      iqcDefaultSkipApplies: !line.inspection_required,
      firstRegisteredAt: firstOf.get(row.inbound_lot_id)?.toISOString() ?? null,
      receivedClosedAt: row.received_closed_at?.toISOString() ?? null,
      closedAutomatically: row.closed_automatically,
      finalizedAt: row.finalized_at?.toISOString() ?? null,
      finalizedByName: row.finalized_by === null ? null : (userName.get(row.finalized_by) ?? null),
      finalizedAutomatically: row.status_code === 'FINALIZED' && row.erp_send_mode_code === 'ON_FINALIZE' && row.finalized_by === null,
      reopenable: reopen !== undefined && reopen.blockers.length === 0, reopenReasonCode: reopen?.reasonCode ?? null,
      reopenBlockerCode: openBlocked ? 'OPEN_RECEIPT_EXISTS' : null, openInboundLotNo: openBlocked ? reopen.openInboundLotNo : null,
      reopened: reopened.has(row.inbound_lot_id), finalizable: finalize?.finalizable ?? false,
      finalizeBlockers: finalize?.blockers ?? [], lotProgress: finalize?.progress ?? NO_PROGRESS,
      customsMissing: customsMissingOf(line.inbound_receipt_po_allocation, row.item),
      autoFinalize: autoFinalizeOf.get(row.inbound_lot_id) ?? null, unallocatedConfirmed: unallocatedConfirmedOf(row, userName),
      erpSendModeCode: row.erp_send_mode_code, versionNo: row.version_no,
    };
  });
}

type AllocationRow = Prisma.inbound_lotGetPayload<{ select: typeof INBOUND_LOT_SELECT }>['inbound_receipt_line']['inbound_receipt_po_allocation'][number];

function unallocatedConfirmedOf(
  row: Prisma.inbound_lotGetPayload<{ select: typeof INBOUND_LOT_SELECT }>, userName: ReadonlyMap<bigint, string>,
): InboundLotView['unallocatedConfirmed'] {
  const { unallocated_confirmed_qty: qty, unallocated_confirmed_at: at, unallocated_confirmed_by: by } = row;
  return qty === null || at === null ? null : { qty: Number(qty), confirmedAt: at.toISOString(), confirmedByName: by === null ? null : (userName.get(by) ?? null) };
}

const NO_PROGRESS: LotProgress = { received: 0, inIqc: 0, inDisposition: 0, disposed: 0, returned: 0 };

/** 초과 = 이 배정 − 그 라인 잔량(발주 − 이 입하 LOT 몫을 뺀 받은 양), 음수면 0(W-01-16 「(초과 n)」). */
function allocationView(row: AllocationRow): InboundLotPoAllocationView {
  const order = row.purchase_order_line.purchase_order;
  const line = row.purchase_order_line;
  const room = Prisma.Decimal.max(ZERO, line.ordered_qty.minus(line.received_qty.minus(row.allocated_qty)));
  return {
    purchaseOrderLineId: Number(row.purchase_order_line_id), purchaseOrderNo: order.purchase_order_no,
    lineNo: row.purchase_order_line.line_no, orderDate: order.order_date.toISOString().slice(0, 10),
    erpPurchaseOrderNo: order.erp_purchase_order_no, qty: Number(row.allocated_qty),
    excessQty: Number(Prisma.Decimal.max(ZERO, row.allocated_qty.minus(room))),
  };
}

/** 외자(ERP 발주유형 PO) 라인 중 통관번호가 빈 라인 — 배정 순서로. 입하 LOT 과 P/O 라인의 품목은 같다(배정 후보가 품목으로 거른다). */
function customsMissingOf(rows: AllocationRow[], item: { item_code: string; item_name: string }): InboundLotCustomsMissingLineView[] {
  return rows
    .filter((row) => isCustomsMissing(row.purchase_order_line))
    .map(allocationView).sort(byOrderAge)
    .map((view) => ({
      purchaseOrderLineId: view.purchaseOrderLineId, erpPurchaseOrderNo: view.erpPurchaseOrderNo as string, lineNo: view.lineNo,
      itemCode: item.item_code, itemName: item.item_name,
    }));
}

/** 자동 배정 순서(발주일·P/O 번호·라인 번호)로 보인다. */
function byOrderAge(left: InboundLotPoAllocationView, right: InboundLotPoAllocationView): number {
  return left.orderDate.localeCompare(right.orderDate) || left.purchaseOrderNo.localeCompare(right.purchaseOrderNo) || left.lineNo - right.lineNo;
}
