import { Prisma } from '@prisma/client';

/**
 * 계약 `StockTransfer`·`StockTransferLine` 으로 옮기는 자리. PR ②③④ 가 그대로 재사용한다.
 *
 * ⛔ `shippedAt`·`receivedAt`·`reasonCode` 는 계약이 `[string,null]` 로 널을 명시했다 —
 * 널이어도 키를 생략하지 않고 «싣는다»(`putaway-task-view.ts` 선례).
 * ⛔ `remarks`·`issueTransactionLineId`·`receiptTransactionLineId` 는 응답 스키마에 없다 —
 * 물리에는 있지만 담지 않는다(I-13.md §7-4).
 */

export type StockTransferRow = Prisma.stock_transferGetPayload<object>;

/** 두 창고의 공장을 함께 읽는 include — `interPlantOf` 가 쓴다. */
export const TRANSFER_PLANTS = {
  warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { plant_id: true } },
  warehouse_stock_transfer_to_warehouse_idTowarehouse: { select: { plant_id: true } },
  // 공장간 반송이 도착해 보낸 공장에 선 「돌아온 불량」 부적합 — 반송 한 건에 하나다.
  returned_nonconformance: { select: { nonconformance_id: true, nonconformance_no: true }, take: 1 },
  // 공장간 반송이면 그 반품 처분의 구분과, 이 반송의 교환품으로 다시 온 이동들.
  return_decision: { select: { return_plan_code: true } },
  replaced_by: { select: { replaced_qty: true } },
  // 이 이동이 교환품으로 이어진 지난번 반송들.
  replacement_of: {
    select: { return_stock_transfer_id: true, replaced_qty: true, linked_automatically: true, return_stock_transfer: { select: { stock_transfer_no: true } } },
    orderBy: { stock_transfer_replacement_id: 'asc' },
  },
} as const;
export type StockTransferPlantsRow = Prisma.stock_transferGetPayload<{ include: typeof TRANSFER_PLANTS }>;

export interface TransferCancellation {
  cancelledAt: Date;
  cancelledByName: string | null;
  cancelReason: string | null;
}

/** 반출을 취소한 이동의 취소 흔적 — 취소는 공통 표(`app.document_cancellation`)에 남아 이동 행과 관계가 없다. */
export async function transferCancellations(
  prisma: Pick<Prisma.TransactionClient, 'document_cancellation'>, rows: readonly Pick<StockTransferRow, 'stock_transfer_id' | 'status_code'>[],
): Promise<Map<bigint, TransferCancellation>> {
  const ids = rows.filter((row) => row.status_code === 'CANCELLED').map((row) => row.stock_transfer_id);
  if (ids.length === 0) return new Map();
  const found = await prisma.document_cancellation.findMany({
    where: { document_type_code: 'STOCK_TRANSFER', document_id: { in: ids } },
    select: { document_id: true, cancelled_at: true, reason_detail: true, worker: { select: { worker_name: true } } },
  });
  return new Map(found.map((row) => [row.document_id, { cancelledAt: row.cancelled_at, cancelledByName: row.worker?.worker_name ?? null, cancelReason: row.reason_detail }]));
}

export const interPlantOf = (row: StockTransferPlantsRow): boolean =>
  row.warehouse_stock_transfer_from_warehouse_idTowarehouse.plant_id !== row.warehouse_stock_transfer_to_warehouse_idTowarehouse.plant_id;
export type StockTransferLineRow = Prisma.stock_transfer_lineGetPayload<object>;

export interface StockTransferView {
  stockTransferId: number;
  stockTransferNo: string;
  transferTypeCode: string;
  fromBusinessUnitId: number;
  toBusinessUnitId: number;
  fromWarehouseId: number;
  toWarehouseId: number;
  requestedAt: string;
  shippedAt: string | null;
  receivedAt: string | null;
  statusCode: string;
  /** 단말은 상세(ETag)를 못 불러 응답의 이 값으로 반출을 취소한다. */
  versionNo: number;
  cancelledAt: string | null;
  cancelledByName: string | null;
  cancelReason: string | null;
  reasonCode: string | null;
  /** 출발 창고와 도착 창고의 공장이 다르다 — LOT 을 통째로 보내고 통째로 받는다. */
  interPlant: boolean;
  /** 공장간 반송(`INTERPLANT_RETURN`)의 반품 처분 — 아니면 null. */
  returnDecisionId: number | null;
  /** 반송이 도착해 보낸 공장에 선 부적합 — 도착 전이거나 반송이 아니면 null. */
  returnNonconformanceId: number | null;
  returnNonconformanceNo: string | null;
  /** 공장간 반송의 반품 처분 구분 — 반송이 아니거나 구분을 안 적었으면 null. */
  returnPlanCode: string | null;
  /** 공장간 반송만 — 이 반송의 교환품으로 다시 들어온 수량. */
  replacedQty: number;
  /** 이 이동이 「지난번 반송의 교환품」으로 이어진 반송들. */
  replacements: { returnStockTransferId: number; returnStockTransferNo: string; qty: number; auto: boolean }[];
  /** `withLines` 목록에만. */
  lines?: StockTransferLineView[];
}

type TransferRelations = Partial<Pick<StockTransferPlantsRow, 'returned_nonconformance' | 'return_decision' | 'replaced_by' | 'replacement_of'>>;

export interface StockTransferLineView {
  stockTransferLineId: number;
  stockTransferId: number;
  lineNo: number;
  itemId: number;
  lotId: number;
  requestedQty: number;
  shippedQty: number;
  receivedQty: number;
  uomId: number;
  fromLocationId: number;
  toLocationId: number;
}

export interface StockTransferDetail {
  stockTransfer: StockTransferView;
  lines: StockTransferLineView[];
  /** 공장간 이동의 도착 확정 응답에만 — 이 도착으로 선 수입검사 의뢰(품목마다 하나 · 검사가 필요 없으면 빈 목록). */
  inspectionRequests?: { inspectionRequestId: number; inspectionRequestNo: string; itemId: number; lotCount: number }[];
}

/** 반송 · 교환품 관계를 함께 읽지 않은 행(위치 이동)은 그 칸들이 비어 있다. */
export function stockTransferView(row: StockTransferRow & TransferRelations, interPlant: boolean, cancellation?: TransferCancellation): StockTransferView {
  const returned = row.returned_nonconformance?.[0];
  return {
    stockTransferId: Number(row.stock_transfer_id),
    stockTransferNo: row.stock_transfer_no,
    transferTypeCode: row.transfer_type_code,
    fromBusinessUnitId: Number(row.from_business_unit_id),
    toBusinessUnitId: Number(row.to_business_unit_id),
    fromWarehouseId: Number(row.from_warehouse_id),
    toWarehouseId: Number(row.to_warehouse_id),
    requestedAt: row.requested_at.toISOString(),
    shippedAt: row.shipped_at === null ? null : row.shipped_at.toISOString(),
    receivedAt: row.received_at === null ? null : row.received_at.toISOString(),
    statusCode: row.status_code,
    versionNo: row.version_no,
    cancelledAt: cancellation?.cancelledAt.toISOString() ?? null,
    cancelledByName: cancellation?.cancelledByName ?? null,
    cancelReason: cancellation?.cancelReason ?? null,
    reasonCode: row.reason_code,
    interPlant,
    returnDecisionId: row.return_decision_id === null ? null : Number(row.return_decision_id),
    returnNonconformanceId: returned === undefined ? null : Number(returned.nonconformance_id),
    returnNonconformanceNo: returned?.nonconformance_no ?? null,
    returnPlanCode: row.return_decision?.return_plan_code ?? null,
    replacedQty: Number(Prisma.Decimal.sum(0, ...(row.replaced_by ?? []).map((link) => link.replaced_qty))),
    replacements: (row.replacement_of ?? []).map((link) => ({
      returnStockTransferId: Number(link.return_stock_transfer_id), returnStockTransferNo: link.return_stock_transfer.stock_transfer_no,
      qty: Number(link.replaced_qty), auto: link.linked_automatically,
    })),
  };
}

export function stockTransferLineView(row: StockTransferLineRow): StockTransferLineView {
  return {
    stockTransferLineId: Number(row.stock_transfer_line_id),
    stockTransferId: Number(row.stock_transfer_id),
    lineNo: row.line_no,
    itemId: Number(row.item_id),
    lotId: Number(row.lot_id),
    requestedQty: Number(row.requested_qty),
    shippedQty: Number(row.shipped_qty),
    receivedQty: Number(row.received_qty),
    uomId: Number(row.uom_id),
    fromLocationId: Number(row.from_location_id),
    toLocationId: Number(row.to_location_id),
  };
}
