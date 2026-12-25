/** 자재별 재고 목록의 줄 · 상태 · 정렬 — DB 를 읽지 않는 부분. */

export type MaterialStockStatus = 'NONE' | 'SHORT' | 'ENOUGH';

/** 계약 `MaterialStock` 과 동형. */
export interface MaterialStockView {
  itemId: number;
  itemCode: string;
  itemName: string;
  itemSpec: string | null;
  itemTypeCode: string;
  uomId: number;
  uomCode: string;
  onHandQty: number;
  availableQty: number;
  reservedQty: number;
  pickedQty: number;
  blockedQty: number;
  inTransitQty: number;
  openPurchaseQty: number | null;
  lastTransactionAt: string | null;
  status: MaterialStockStatus;
  unitRequiredQty: number | null;
  requiredQty: number | null;
  regrindQty: number | null;
  shortageQty: number | null;
  producibleQty: number | null;
}

/**
 * 재고도 없고 오는 중인 것도 없으면 「재고 없음」이다 — 보유 0 이어도 이동 중이 있으면 곧 들어올 물건이라 없음이 아니다.
 * 부족이면서 재고도 없으면 「재고 없음」이 먼저다.
 */
export function statusOf(row: Pick<MaterialStockView, 'onHandQty' | 'inTransitQty' | 'shortageQty'>): MaterialStockStatus {
  if (row.onHandQty === 0 && row.inTransitQty === 0) return 'NONE';
  return row.shortageQty !== null && row.shortageQty > 0 ? 'SHORT' : 'ENOUGH';
}

export const byCode = (a: MaterialStockView, b: MaterialStockView): number => a.itemCode.localeCompare(b.itemCode) || a.itemId - b.itemId;

export function matchesText(row: MaterialStockView, q: string | undefined): boolean {
  const needle = q?.trim().toLowerCase() ?? '';
  if (needle === '') return true;
  return [row.itemCode, row.itemName, row.itemSpec ?? ''].some((text) => text.toLowerCase().includes(needle));
}
