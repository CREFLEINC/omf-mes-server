/** 자재별 재고 목록의 줄 · 상태 · 정렬 — DB 를 읽지 않는 부분. */

export type MaterialStockStatus = 'NONE' | 'SHORT' | 'ENOUGH' | 'NOT_REQUIRED';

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

const SORT_KEYS = {
  itemCode: (row: MaterialStockView) => row.itemCode,
  onHandQty: (row: MaterialStockView) => row.onHandQty,
  availableQty: (row: MaterialStockView) => row.availableQty,
  openPurchaseQty: (row: MaterialStockView) => row.openPurchaseQty,
  lastTransactionAt: (row: MaterialStockView) => row.lastTransactionAt,
} as const;

type SortField = keyof typeof SORT_KEYS;

const byCode = (a: MaterialStockView, b: MaterialStockView): number => a.itemCode.localeCompare(b.itemCode) || a.itemId - b.itemId;

/**
 * `sort` 는 계약 enum 이 걸러 온다. 열만 오면 품목코드는 오름차순, 나머지는 내림차순(큰 것 · 최근 것 먼저)이다.
 * 값이 없는 줄은 방향과 상관없이 뒤다 — 「입고 예정을 셀 수 없음」이 0 보다 앞에 서면 가장 많이 오는 자재처럼 보인다.
 */
export function sorterOf(sort: string | undefined): (a: MaterialStockView, b: MaterialStockView) => number {
  if (sort === undefined) return byCode;
  const [name, direction] = sort.split(',');
  const field = name as SortField;
  const key = SORT_KEYS[field];
  const descending = direction === undefined ? field !== 'itemCode' : direction === 'desc';
  return (a, b) => {
    const left = key(a);
    const right = key(b);
    if (left === null || right === null) return left === right ? byCode(a, b) : left === null ? 1 : -1;
    // ISO 시각 글자는 글자 순서가 곧 시간 순서다.
    const compared = typeof left === 'number' ? left - (right as number) : left.localeCompare(right as string);
    return (descending ? -compared : compared) || byCode(a, b);
  };
}

export function matchesText(row: MaterialStockView, q: string | undefined): boolean {
  const needle = q?.trim().toLowerCase() ?? '';
  if (needle === '') return true;
  return [row.itemCode, row.itemName, row.itemSpec ?? ''].some((text) => text.toLowerCase().includes(needle));
}
