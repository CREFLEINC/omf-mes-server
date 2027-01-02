import { Prisma } from '@prisma/client';

import { toDateString } from '../../common/master';
import { shiftTimeOf } from '../../core/calendar/shift-crossing';
import type { DemandWorkOrderView } from '../demand-work-orders';
import type { ItemPackaging } from './item-packaging';
import type { ItemReceiptView, ReceiptState } from './order-receipt';
import type { PickedLotView } from './picking-picked-lots';
import { CompletionView } from './whole-lot/completion-record';
import { GuideLocation } from './whole-lot/location-guide';

/**
 * 계약 `PickingOrder`·`PickingLine` 으로 옮기는 자리. 라인의 **파생 8칸**이 여기서 난다
 * (`held`·`holdReasonCode` · 마스터 6칸 중 `itemCode`·`itemName`·`lotNo`·`locationCode`·
 * `expiryDate`·`manufacturedAt` · `pickSequenceRank`).
 *
 * ⛔ 널이어도 **키를 생략하지 않는다** — `assignedWorkerId`·`inventoryReservationId`·
 * `holdReasonCode`·`expiryDate`·`manufacturedAt`·`pickSequenceRank` 전부 계약이 `null` 을
 * 허용한 칸이다(`goods-issue-view.ts:77` 선례 · I-8.md R-20).
 */

export const PICKING_LINE_INCLUDE = {
  item: { select: { item_code: true, item_name: true, erp_spec: true, shelf_life_days: true } },
  lot: { select: { lot_no: true, expiry_date: true, manufactured_at: true } },
  location: { select: { location_code: true, alias_name: true } },
  material_issue_request_line: { select: { required_qty: true, package_qty: true, cart_load_qty: true } },
} as const;

export type PickingOrderRow = Prisma.picking_orderGetPayload<object>;
export type PickingLineRow = Prisma.picking_lineGetPayload<{ include: typeof PICKING_LINE_INCLUDE }>;

export interface PickingOrderView {
  pickingOrderId: number;
  pickingOrderNo: string;
  pickingTypeCode: string;
  sourceDocumentTypeCode: string;
  sourceDocumentId: number;
  warehouseId: number;
  statusCode: string;
  assignedWorkerId: number | null;
  /** 통째 지시서(피처 021) — 생산 창고 W/O 출고. PDA M-01-16 만 다룬다. */
  wholeLot: boolean;
  /** 품목 단위 지시서(사용자 결정 2026-12-26) — LOT 을 찍어 집는다(`:pick-item`). 줄은 집은 LOT 뿐이다. */
  itemLevel: boolean;
  /** 출발 창고 이름 — M-01-16 목록이 창고별로 묶는다(FR-020a). */
  warehouseName: string;
  /** 목록 카드(M-01-16) — W/O 번호 · 출고 작업일 · 자재 수 · 집은 LOT 수. 출고 요청이 원천이 아니면 null·0. */
  workOrderNo: string | null;
  issueWorkDate: string | null;
  itemCount: number;
  pickedLotCount: number;
  /** 출고 대기 LOT 수 — 집었지만 내지 않은 LOT(피킹 때 나눈 LOT 포함). 끝난 지시서는 0. */
  waitingLotCount: number;
  /** 피킹을 마친 품목 수 — `itemCount` 와 함께 「1/3」으로 보인다. 재고가 없어 더 못 집는 품목은 세지 않는다. */
  pickedItemCount: number;
  /** 출고를 마친 품목 수 — `itemCount` 와 함께 출고 대기 막대로 보인다. 일부만 내보낸 품목은 세지 않는다. */
  issuedItemCount: number;
  /** 입고를 마친 품목 수 — 출고를 마친 품목 가운데 더 받을 양이 없는 것. 같은 창고 안의 출고와 출하 피킹은 0. */
  receivedItemCount: number;
  /** 다른 창고로 일부라도 보낸 품목 수와, 그중 지금까지 보낸 것에 더 받을 양이 없는 품목 수 — PDA 자재 입고가 「1/8」로 보인다. */
  sentItemCount: number;
  sentReceivedItemCount: number;
  /** 집을 재고 있음 — 열린 통째 지시서만 거짓일 수 있다(집은 줄 없음 · 남은 품목의 집을 LOT 없음). PDA 홈 배지는 참만 센다. */
  stockAvailable: boolean;
  /** PDA 목록 카드 — 받는 창고 · 첫 줄 품목 · 요청 수량 합(단위가 하나일 때만). 출하 피킹은 null. */
  toWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string } | null;
  /** 받는 위치 — 원천 출고 요청의 입고지. 입고지가 없는 W/O 출고(바로 소모)와 출하 피킹은 null. */
  toLocation: { locationId: number; locationCode: string; locationAlias: string | null } | null;
  leadItem: { itemId: number; itemCode: string; itemName: string; itemSpec: string | null } | null;
  requestedQty: number | null;
  uomCode: string | null;
  /**
   * PDA M-01-16 목록 묶음(client#2414) — 원천 W/O 의 계획 시작 · 계획 날짜 · 교대 · 라인 · 품목. W/O 가 없으면 모두 null.
   * 라인만은 W/O 가 없는 보충 요청이면 그 요청을 일으킨 W/O(`demand_work_order_id`)의 라인이다(PL13 보충 피킹 · 사용자 결정 2026-12-21).
   */
  plannedStartAt: string | null;
  planDate: string | null;
  plannedShift: { shiftId: number; shiftCode: string; shiftName: string; startTime: string; endTime: string } | null;
  productionLine: { productionLineId: number; lineCode: string; lineName: string; nameVi: string | null } | null;
  workOrderItem: { itemId: number; itemCode: string; itemName: string; nameVi: string | null } | null;
  /** 원천 출고 요청의 번호 · 등록 시각 · 도착 기한(client#2727) — 출하 피킹은 null. 도착 기한은 요청에 적지 않았으면 null. */
  issueRequestNo: string | null;
  requestedAt: string | null;
  requiredAt: string | null;
  /** 긴급 — 2근무일 전 0시가 지난 뒤에 배포한 W/O 의 자재다(`arrivalDeadline`). */
  urgent: boolean;
  /** 추가 지시서 — 같은 출고 요청에 먼저 만든, 취소되지 않은 지시서가 있다. 출하 피킹은 거짓. */
  additional: boolean;
  /** 이 지시서의 자재를 쓸 W/O — 줄들의 W/O 를 합친 것(client#2727). */
  demandWorkOrders: DemandWorkOrderView[];
  /** 다른 창고로 보낸 지시서의 수령 상태 · 보낸 일시 · 수령 지연 근무일(client#3140). 아직 안 보냈거나 같은 창고 안의 출고면 null · null · 0. */
  receiptStateCode: ReceiptState | null;
  issuedAt: string | null;
  receiptLateDays: number;
}

export interface PickingLineView {
  pickingLineId: number;
  pickingOrderId: number;
  lineNo: number;
  itemId: number;
  lotId: number;
  locationId: number;
  plannedQty: number;
  requiredQty: number | null;
  packageQty: number | null;
  cartLoadQty: number | null;
  pickedQty: number;
  issuedQty?: number;
  /** 이 라인이 집은 LOT 들 — 피킹 때 나눈 소포장 · 소포장 밖에서 집힌 라인 LOT(R3). */
  pickedLots?: PickedLotView[];
  /** 라인 LOT 이 라인 위치에 남긴 양(보유 − 집힘 · R3). */
  lotRemainingQty?: number;
  uomId: number;
  inventoryReservationId: number | null;
  statusCode: string;
  held: boolean;
  holdReasonCode: string | null;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  lotNo: string;
  locationCode: string;
  expiryDate: string | null;
  manufacturedAt: string | null;
  pickSequenceRank: number | null;
  /** 배정이 만든 추천 줄 — 통째 집기(`:pick-lot`)가 새로 넣은 줄은 거짓(「추천 LOT 외」). */
  recommended: boolean;
  /**
   * 통째 지시서만 — 그 LOT 을 지금 이 창고에서 집을 수 있는가(이 지시서가 집은 줄은 참). 거짓이면 PDA 가 추천 목록에서
   * 숨긴다(다른 W/O 로 나감 · 다른 지시서가 집음 · 보류 등 · omf-all-around#469).
   */
  pickable?: boolean;
  /** 상세에만 — 이 줄의 자재를 쓸 W/O. */
  demandWorkOrders?: DemandWorkOrderView[];
}

/** 통째 지시서 품목 요약(피처 021 FR-021). 집을 양은 음수일 수 있다 — 화면이 0 아래를 0 으로 보인다. */
export interface PickingItemView extends ItemPackaging, ItemReceiptView {
  itemId: number;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  uomCode: string;
  requestedQty: number;
  cartLoadQty: number | null;
  pickedQty: number;
  remainingQty: number;
  plannedIssueQty: number;
  excessQty: number;
  fullyPicked: boolean;
  /** 집을 LOT 없음 — 요청보다 덜 집었는데 이 창고에 더 집을 LOT 이 없다(omf-all-around#469). */
  noLotLeft: boolean;
  /** 품목 단위 지시서만 — 남은 수량 가운데 순서대로 나눈 재고로 못 채우는 양(사용자 결정 2026-12-26). */
  noStockQty?: number;
  /** 품목 단위 지시서만 — `noStockQty` 가운데 「실재고 부족」으로 묶인 재고가 있는 양. */
  shortageQty?: number;
  /** 품목 단위 지시서만 — 이 자재를 쓸 W/O 가 지시서의 `demandWorkOrders` 와 다를 때. 집기 전에는 줄이 없어 품목에 싣는다. */
  demandWorkOrders?: DemandWorkOrderView[];
  /** 위치 안내 — 열린 지시서의 남은 양만큼 지금 나갈 LOT 의 위치(오래된 순 · 같은 위치 합침 · LOT 번호 없음). */
  locations: GuideLocation[];
}

export interface PickingOrderDetail {
  pickingOrder: PickingOrderView;
  lines: PickingLineView[];
  /** 통째 지시서만. */
  items?: PickingItemView[];
  /** 통째 지시서만 — 출고 완료 기록(완료 전 null). */
  completion?: CompletionView | null;
}

const LINE_SELECT = { production_line_id: true, line_code: true, line_name: true, name_vi: true } as const;

export const WORK_ORDER_PLAN_SELECT = {
  work_order_no: true,
  planned_start_at: true,
  production_plan: { select: { plan_date: true } },
  shift: { select: { shift_id: true, shift_code: true, shift_name: true, start_time: true, end_time: true } },
  production_line: { select: LINE_SELECT },
  item: { select: { item_id: true, item_code: true, item_name: true, name_vi: true } },
} as const;

/** 보충 요청을 일으킨 W/O(`demand_work_order_id`) — 라인만 읽는다. */
export const DEMAND_WORK_ORDER_SELECT = { production_line: { select: LINE_SELECT } } as const;

type WorkOrderPlanRow = Prisma.work_orderGetPayload<{ select: typeof WORK_ORDER_PLAN_SELECT }>;
type DemandWorkOrderRow = Prisma.work_orderGetPayload<{ select: typeof DEMAND_WORK_ORDER_SELECT }>;

export function workOrderPlan(
  workOrder: WorkOrderPlanRow | null,
  demandWorkOrder: DemandWorkOrderRow | null = null,
): Pick<PickingOrderView, 'plannedStartAt' | 'planDate' | 'plannedShift' | 'productionLine' | 'workOrderItem'> {
  const shift = workOrder?.shift ?? null;
  // 보충 요청은 W/O 가 없어(ck_mir_type_wo) 두 W/O 가 함께 오지 않는다. PDA 보충 피킹이 어느 라인 몫인지 보인다.
  const line = workOrder?.production_line ?? demandWorkOrder?.production_line ?? null;
  const item = workOrder?.item ?? null;
  return {
    plannedStartAt: workOrder?.planned_start_at?.toISOString() ?? null,
    planDate: toDateString(workOrder?.production_plan?.plan_date ?? null),
    plannedShift: shift === null ? null : {
      shiftId: Number(shift.shift_id), shiftCode: shift.shift_code, shiftName: shift.shift_name,
      startTime: shiftTimeOf(shift.start_time), endTime: shiftTimeOf(shift.end_time),
    },
    productionLine: line === null
      ? null
      : { productionLineId: Number(line.production_line_id), lineCode: line.line_code, lineName: line.line_name, nameVi: line.name_vi },
    workOrderItem: item === null
      ? null
      : { itemId: Number(item.item_id), itemCode: item.item_code, itemName: item.item_name, nameVi: item.name_vi },
  };
}

export function pickingOrderView(
  row: PickingOrderRow,
  extra: Omit<PickingOrderView, 'pickingOrderId' | 'pickingOrderNo' | 'pickingTypeCode' | 'sourceDocumentTypeCode'
    | 'sourceDocumentId' | 'warehouseId' | 'statusCode' | 'assignedWorkerId'>,
): PickingOrderView {
  return {
    pickingOrderId: Number(row.picking_order_id),
    pickingOrderNo: row.picking_order_no,
    pickingTypeCode: row.picking_type_code,
    sourceDocumentTypeCode: row.source_document_type_code,
    sourceDocumentId: Number(row.source_document_id),
    warehouseId: Number(row.warehouse_id),
    statusCode: row.status_code,
    assignedWorkerId: row.assigned_worker_id === null ? null : Number(row.assigned_worker_id),
    ...extra,
  };
}

/**
 * `holdReasonCode` 는 **미해제 보류가 있을 때의 사유 하나**다 — 겹쳐 걸린 LOT 이면 `held_at`
 * 최신 것만 실린다(계약에 여러 사유를 담을 칸이 없다 · I-8.md R-24 ⓒ).
 * ⛔ `judgment_type_control.blocks_picking` 은 여기 안 섞는다 — 계약 `held` 는 `trace.lot_hold`
 * 파생뿐이라 차단 축이 둘로 갈린다(I-8.md R-17 · 알려둘 것 ⓝ).
 */
export function pickingLineView(
  row: PickingLineRow,
  holdReasonCode: string | null,
  pickSequenceRank: number | null,
): PickingLineView {
  return {
    pickingLineId: Number(row.picking_line_id),
    pickingOrderId: Number(row.picking_order_id),
    lineNo: row.line_no,
    itemId: Number(row.item_id),
    lotId: Number(row.lot_id),
    locationId: Number(row.location_id),
    plannedQty: Number(row.planned_qty),
    requiredQty: optionalQty(row.material_issue_request_line?.required_qty ?? null),
    packageQty: optionalQty(row.material_issue_request_line?.package_qty ?? null),
    cartLoadQty: optionalQty(row.material_issue_request_line?.cart_load_qty ?? null),
    pickedQty: Number(row.picked_qty),
    uomId: Number(row.uom_id),
    inventoryReservationId:
      row.inventory_reservation_id === null ? null : Number(row.inventory_reservation_id),
    statusCode: row.status_code,
    held: holdReasonCode !== null,
    holdReasonCode,
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    itemSpec: row.item.erp_spec,
    lotNo: row.lot.lot_no,
    locationCode: row.location.location_code,
    expiryDate: toDateString(row.lot.expiry_date),
    manufacturedAt: row.lot.manufactured_at === null ? null : row.lot.manufactured_at.toISOString(),
    pickSequenceRank,
    recommended: row.recommended,
  };
}

/**
 * 통째 지시서의 `pickSequenceRank`(피처 021 D-8) — 품목마다 추천 줄의 배정 순서(`line_no`)다. 배정이 FEFO → 입고 순으로
 * 줄을 매겼으므로 기한·제조일로 다시 매기지 않는다. 추천 밖 줄은 순위가 없다.
 */
export function recommendedRanks(lines: readonly (RankLine & { recommended: boolean })[]): Map<bigint, number | null> {
  const ranks = new Map<bigint, number | null>();
  const next = new Map<bigint, number>();
  for (const line of [...lines].sort((a, b) => a.line_no - b.line_no)) {
    if (!line.recommended) {
      ranks.set(line.picking_line_id, null);
      continue;
    }
    const rank = (next.get(line.item_id) ?? 0) + 1;
    next.set(line.item_id, rank);
    ranks.set(line.picking_line_id, rank);
  }
  return ranks;
}

/** `pickSequenceRanks` 가 보는 것 — `PickingLineRow` 가 구조로 만족한다(단위 테스트가 이 모양만 짓는다). */
export interface RankLine {
  picking_line_id: bigint;
  item_id: bigint;
  line_no: number;
  item: { shelf_life_days: number | null };
  lot: { expiry_date: Date | null; manufactured_at: Date | null };
}

/**
 * 라인 → `pickSequenceRank`. **이 지시 «안»의 같은 품목 라인들 사이 순위**다(1 이 우선).
 * ⛔ 지시 밖 재고는 안 센다 — 응답이 라인 집합이라 담을 칸이 없다(I-8.md §8-3 · 문의 045 ⓒ).
 * 정렬 키가 널인 라인은 순위 매김에서 빠지고 **`null`** 이 된다(계약 ⌜정렬 근거가 없으면
 * 비어 온다 — 「1순위」가 아니다⌝ · 키 생략이 아니다 · I-8.md R-20). 동률은 `line_no` 로 고정한다.
 */
export function pickSequenceRanks(lines: readonly RankLine[]): Map<bigint, number | null> {
  const ranks = new Map<bigint, number | null>();
  const byItem = new Map<bigint, { line: RankLine; key: number }[]>();

  for (const line of lines) {
    ranks.set(line.picking_line_id, null);
    const key = sortKey(line);
    if (key === null) continue;
    const bucket = byItem.get(line.item_id);
    if (bucket === undefined) byItem.set(line.item_id, [{ line, key }]);
    else bucket.push({ line, key });
  }

  for (const bucket of byItem.values()) {
    bucket.sort((a, b) => a.key - b.key || a.line.line_no - b.line.line_no);
    bucket.forEach((entry, index) => ranks.set(entry.line.picking_line_id, index + 1));
  }
  return ranks;
}

/**
 * 유효기한 관리 품목(`shelf_life_days` 있음)은 FEFO(`lot.expiry_date`) · 아니면
 * FIFO(`lot.manufactured_at`). ⛔ `item.fifo_policy_code` 는 **안 본다** — NOT NULL 기본 `FIFO`
 * 라 오늘 언제나 참이고, 조건으로 걸면 계약이 적지 않은 셋째 갈래가 생긴다(I-8.md R-21).
 */
function sortKey(line: RankLine): number | null {
  const value =
    line.item.shelf_life_days === null ? line.lot.manufactured_at : line.lot.expiry_date;
  return value === null ? null : value.getTime();
}

function optionalQty(value: Prisma.Decimal | null): number | null {
  return value === null ? null : Number(value);
}
