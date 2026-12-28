import { materialLotBlockReason } from '../../core/lot/lot-usable';

/** 실사에서 처음 발견된 LOT 의 재고 상태를 정하는 데 읽는 LOT 칸. */
export const FOUND_LOT_SELECT = {
  lot_id: true, lot_no: true, lot_type_code: true, status_code: true, lifecycle_status_code: true,
} as const;

export interface FoundLot {
  lot_id: bigint;
  lot_no: string;
  lot_type_code: string;
  status_code: string;
  lifecycle_status_code: string | null;
}

export interface FoundStockStatus {
  qualityStatusCode: string;
  inventoryStatusCode: string;
}

/** LOT 없이 실사에서 발견된 재고 — 품질을 알 수 없어 보류로 넣는다(omf-all-around#536 · 사용자 결정 2026-12-28). */
export const NO_LOT_STATUS: FoundStockStatus = { qualityStatusCode: 'INSPECTION_PENDING', inventoryStatusCode: 'ON_HOLD' };

const NOT_IN_USE = new Set(['WAITING', 'VOIDED']);
export const NO_STATUS_MESSAGE = '이 위치에 그 품목의 재고가 없어 어느 상태로 넣을지 정할 수 없습니다.';

/**
 * 그 위치에 재고가 없던 LOT 을 실사 차이로 넣을 때의 상태 — LOT 의 «지금» 품질 판정을 따른다(omf-all-around#536 · 사용자 결정 2026-12-28).
 * 정상은 가용, 불량 · 폐기는 보류다. 검사 대기는 제품 입고와 같이 원장에 가용으로 적는다 — 화면에는 보류로 보이고 집을 수 없으며,
 * 합격하면 저절로 가용이 된다. 원장에 보류로 적으면 합격해도 풀리지 않는다.
 * 문자열은 넣을 수 없는 까닭이다 — 아직 입하 · 생산되지 않았거나 폐기된 LOT 은 재고가 될 수 없다.
 */
export function foundStockStatus(lot: FoundLot | undefined): FoundStockStatus | string {
  if (lot === undefined) return NO_STATUS_MESSAGE;
  if (lot.lifecycle_status_code !== null && NOT_IN_USE.has(lot.lifecycle_status_code)) {
    return materialLotBlockReason(lot) ?? NO_STATUS_MESSAGE;
  }
  if (lot.status_code === 'NORMAL' || lot.status_code === 'INSPECTION_PENDING') {
    return { qualityStatusCode: lot.status_code, inventoryStatusCode: 'AVAILABLE' };
  }
  return { qualityStatusCode: 'DEFECTIVE', inventoryStatusCode: 'ON_HOLD' };
}
