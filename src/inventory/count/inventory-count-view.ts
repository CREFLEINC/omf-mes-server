import { Prisma } from '@prisma/client';

import type { AdjustmentLockCode } from '../adjustment/count-line-state';

export type InventoryCountRow = Prisma.inventory_countGetPayload<object>;
export type InventoryCountLineRow = Prisma.inventory_count_lineGetPayload<{
  include: {
    item: { select: { item_code: true; item_name: true; name_ko: true; name_vi: true } };
    lot: { select: { lot_no: true } };
    location: { select: { location_code: true } };
  };
}>;

export interface InventoryCountView {
  inventoryCountId: number;
  inventoryCountNo: string;
  countTypeCode: string;
  warehouseId: number;
  plannedDate: string;
  blindCount: boolean;
  statusCode: string;
}

export interface InventoryCountLineView {
  inventoryCountLineId: number;
  inventoryCountId: number;
  lineNo: number;
  locationId: number;
  itemId: number;
  lotId: number | null;
  systemQty?: number;
  /** `withCurrentQty` 목록에만. */
  currentQty?: number;
  countedQty: number;
  varianceQty: number;
  uomId: number;
  varianceReasonCode: string | null;
  countedBy: number | null;
  countedAt: string;
  counted: boolean;
  itemCode: string;
  itemName: string;
  itemNameKo: string | null;
  itemNameVi: string | null;
  lotNo: string | null;
  locationCode: string;
  /** 결재 중 · 승인됨(반영 전) 조정이 잡아 다시 셀 수 없는 줄의 까닭. 다시 셀 수 있으면 `null`(omf-all-around#451). */
  adjustmentLockCode: AdjustmentLockCode | null;
}

export interface InventoryCountSummary {
  plannedCount: number;
  countedCount: number;
  uncountedCount: number;
  varianceCount: number;
  closable: boolean;
  closeBlockedReasonCode: string | null;
}

export interface InventoryCountDetail {
  inventoryCount: InventoryCountView;
  summary: InventoryCountSummary;
}

export function inventoryCountView(row: InventoryCountRow): InventoryCountView {
  return {
    inventoryCountId: Number(row.inventory_count_id),
    inventoryCountNo: row.inventory_count_no,
    countTypeCode: row.count_type_code,
    warehouseId: Number(row.warehouse_id),
    plannedDate: row.planned_date.toISOString().slice(0, 10),
    blindCount: row.blind_count,
    statusCode: row.status_code,
  };
}

/**
 * 블라인드이면 systemQty를 언제나 생략한다. 미실사는 차이에서도 장부가 역산되지 않게 0이다.
 * `liveBook` — 아직 세지 않은 줄의 지금 재고(omf-all-around#411). 주면 개시 때 장부 대신 이 값을 보인다.
 * `lockCode` — 실사 저장이 이 줄의 수정을 거절하는 까닭(`countLineHolds` 의 `LOCKED` · #451).
 */
export function inventoryCountLineView(
  row: InventoryCountLineRow,
  blindCount: boolean,
  liveBook?: Prisma.Decimal,
  lockCode: AdjustmentLockCode | null = null,
): InventoryCountLineView {
  return {
    inventoryCountLineId: Number(row.inventory_count_line_id),
    inventoryCountId: Number(row.inventory_count_id),
    lineNo: row.line_no,
    locationId: Number(row.location_id),
    itemId: Number(row.item_id),
    lotId: row.lot_id === null ? null : Number(row.lot_id),
    ...(blindCount ? {} : { systemQty: Number(liveBook ?? row.system_qty) }),
    countedQty: row.counted ? Number(row.counted_qty) : 0,
    varianceQty: row.counted ? Number(row.variance_qty) : 0,
    uomId: Number(row.uom_id),
    varianceReasonCode: row.variance_reason_code,
    countedBy: row.counted_by === null ? null : Number(row.counted_by),
    countedAt: row.counted_at.toISOString(),
    counted: row.counted,
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    itemNameKo: row.item.name_ko,
    itemNameVi: row.item.name_vi,
    lotNo: row.lot?.lot_no ?? null,
    locationCode: row.location.location_code,
    adjustmentLockCode: lockCode,
  };
}
