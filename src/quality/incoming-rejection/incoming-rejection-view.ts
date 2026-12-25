import { IncomingRejectionOrigin } from './incoming-rejection-query';

export interface IncomingRejectionRow {
  nonconformance_id: bigint; nonconformance_no: string; opened_at: Date; item_id: bigint; item_code: string; item_name: string;
  origin_code: IncomingRejectionOrigin; plant_id: bigint; plant_name: string;
  supplier_id: bigint | null; supplier_name: string | null; inbound_lot_id: bigint | null; inbound_lot_no: string | null;
  from_plant_id: bigint | null; from_plant_name: string | null; stock_transfer_id: bigint | null; stock_transfer_no: string | null;
  rejected_qty: unknown; uom_id: bigint;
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
}

const idOf = (value: bigint | null): number | null => (value === null ? null : Number(value));

export function incomingRejectionView(row: IncomingRejectionRow): IncomingRejectionView {
  const supplier = row.origin_code === 'SUPPLIER';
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
  };
}
