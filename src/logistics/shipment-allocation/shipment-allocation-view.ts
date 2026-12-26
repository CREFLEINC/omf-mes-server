import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';

/**
 * 계약 `ShipmentLotAllocation` 으로 옮기는 자리(I-22 PR ⑦a).
 * ⛔ 널 정책(§1-4-0) — `lotNo` 는 널을 «못 받는» 선택 칸(값이 없으면 키를 생략한다 · `omitEmpty`).
 */

export interface ShipmentAllocationRow {
  shipment_lot_allocation_id: bigint;
  shipment_id: bigint;
  shipment_line_id: bigint;
  item_id: bigint;
  item_code: string;
  item_name: string;
  erp_spec?: string | null;
  lot_id: bigint;
  lot_no: string | null;
  warehouse_id: bigint;
  allocated_qty: Prisma.Decimal;
  uom_id: bigint;
  /** 출하 내역 상세만 — 그 LOT 의 출하 관리 코드(피처 010). */
  management_code?: string | null;
}

export interface ShipmentLotAllocationView {
  shipmentLotAllocationId: number;
  shipmentId: number;
  shipmentLineId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  /** 품목 규격 — 출하 내역 상세만 싣는다. */
  itemSpec?: string | null;
  lotId: number;
  lotNo?: string;
  warehouseId: number;
  allocatedQty: number;
  uomId: number;
  oqcPassed: boolean;
  /** 출하 관리 코드(피처 010 FR-020) — 출하 내역 상세만 싣는다. */
  managementCode?: string | null;
}

/**
 * `oqcPassed` 는 호출자가 `shipment-inspection.ts` 의 공용 함수로 계산해 넘긴다(R-10) — 여기서
 * 다시 판정하지 않는다.
 */
export function shipmentLotAllocationView(
  row: ShipmentAllocationRow,
  oqcPassed: boolean,
): ShipmentLotAllocationView {
  return omitEmpty({
    shipmentLotAllocationId: Number(row.shipment_lot_allocation_id),
    shipmentId: Number(row.shipment_id),
    shipmentLineId: Number(row.shipment_line_id),
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    itemSpec: row.erp_spec,
    lotId: Number(row.lot_id),
    lotNo: row.lot_no ?? undefined,
    warehouseId: Number(row.warehouse_id),
    allocatedQty: Number(row.allocated_qty),
    uomId: Number(row.uom_id),
    oqcPassed,
    managementCode: row.management_code,
  });
}
