import { IncomingRejectionOrigin, IncomingRejectionStage } from './incoming-rejection-query';

export interface IncomingRejectionRow {
  nonconformance_id: bigint; nonconformance_no: string; opened_at: Date; item_id: bigint; item_code: string; item_name: string;
  origin_code: IncomingRejectionOrigin; plant_id: bigint; plant_name: string;
  supplier_id: bigint | null; supplier_name: string | null; inbound_lot_id: bigint | null; inbound_lot_no: string | null;
  from_plant_id: bigint | null; from_plant_name: string | null; stock_transfer_id: bigint | null; stock_transfer_no: string | null;
  rejected_qty: unknown; uom_id: bigint; decided_qty: unknown; sent_out_qty: unknown; replaced_qty: unknown;
  dispositions: IncomingRejectionDispositionView[]; stage_code: IncomingRejectionStage;
  returned_from_id: bigint | null; returned_from_no: string | null; sorted_from_id: bigint | null; sorted_from_no: string | null;
  returned_as: { nonconformanceId: number; nonconformanceNo: string }[];
}

/** 처분 한 건 — `sentQty` 는 폐기 · 반품 출고와 공장간 반송으로 나간 수량, `replacedQty` 는 그 교환품으로 다시 들어온 수량. */
export interface IncomingRejectionDispositionView {
  dispositionDecisionId: number;
  dispositionTypeCode: string;
  decisionQty: number;
  returnPlanCode: string | null;
  returnMethodCode: string | null;
  sentQty: number;
  replacedQty: number;
}

/** 이어진 건 — 돌아온 불량의 원래 건(RETURNED_FROM) · 반송해 보낸 공장에 선 건(RETURNED_AS) · 선별의 원래 건(SORTED_FROM). */
export interface IncomingRejectionLinkView {
  relationCode: 'RETURNED_FROM' | 'RETURNED_AS' | 'SORTED_FROM';
  nonconformanceId: number;
  nonconformanceNo: string;
}

/** 계약 `IncomingRejection`. */
export interface IncomingRejectionView {
  nonconformanceId: number;
  nonconformanceNo: string;
  openedAt: string;
  plantId: number;
  plantName: string;
  originCode: IncomingRejectionOrigin;
  supplierId: number | null;
  supplierName: string | null;
  inboundLotId: number | null;
  inboundLotNo: string | null;
  fromPlantId: number | null;
  fromPlantName: string | null;
  stockTransferId: number | null;
  stockTransferNo: string | null;
  itemId: number;
  itemCode: string;
  itemName: string;
  rejectedQty: number;
  uomId: number;
  decidedQty: number;
  sentOutQty: number;
  replacedQty: number;
  stageCode: IncomingRejectionStage;
  dispositions: IncomingRejectionDispositionView[];
  linked: IncomingRejectionLinkView[];
}

const idOf = (value: bigint | null): number | null => (value === null ? null : Number(value));

export function incomingRejectionView(row: IncomingRejectionRow): IncomingRejectionView {
  const supplier = row.origin_code === 'SUPPLIER';
  const linked: IncomingRejectionLinkView[] = [];
  if (row.returned_from_id !== null && row.returned_from_no !== null) {
    linked.push({ relationCode: 'RETURNED_FROM', nonconformanceId: Number(row.returned_from_id), nonconformanceNo: row.returned_from_no });
  }
  if (row.sorted_from_id !== null && row.sorted_from_no !== null) {
    linked.push({ relationCode: 'SORTED_FROM', nonconformanceId: Number(row.sorted_from_id), nonconformanceNo: row.sorted_from_no });
  }
  for (const next of row.returned_as) linked.push({ relationCode: 'RETURNED_AS', nonconformanceId: Number(next.nonconformanceId), nonconformanceNo: next.nonconformanceNo });
  return {
    nonconformanceId: Number(row.nonconformance_id), nonconformanceNo: row.nonconformance_no, openedAt: row.opened_at.toISOString(),
    plantId: Number(row.plant_id), plantName: row.plant_name, originCode: row.origin_code,
    supplierId: idOf(row.supplier_id), supplierName: row.supplier_name,
    inboundLotId: idOf(row.inbound_lot_id), inboundLotNo: row.inbound_lot_no,
    // 공급사 입하 건에는 보낸 공장 · 이동 전표가 없다.
    fromPlantId: supplier ? null : idOf(row.from_plant_id), fromPlantName: supplier ? null : row.from_plant_name,
    stockTransferId: idOf(row.stock_transfer_id), stockTransferNo: row.stock_transfer_no,
    itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name,
    rejectedQty: Number(row.rejected_qty), uomId: Number(row.uom_id),
    decidedQty: Number(row.decided_qty), sentOutQty: Number(row.sent_out_qty), replacedQty: Number(row.replaced_qty),
    stageCode: row.stage_code,
    dispositions: row.dispositions.map((d) => ({
      dispositionDecisionId: Number(d.dispositionDecisionId), dispositionTypeCode: d.dispositionTypeCode, decisionQty: Number(d.decisionQty),
      returnPlanCode: d.returnPlanCode, returnMethodCode: d.returnMethodCode, sentQty: Number(d.sentQty), replacedQty: Number(d.replacedQty),
    })),
    linked,
  };
}
