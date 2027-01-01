/** 자재별 재고 목록의 줄 · 상태 · 정렬 · 쪽 — DB 를 읽지 않는 부분. */
import { PageMeta, pageRequest } from '../../common/pagination';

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
  /** PDA 「실재고 부족」으로 묶은 양 — `shortageQty`(필요량보다 모자란 양)와 다르다. */
  stockShortageQty: number;
  inTransitQty: number;
  openPurchaseQty: number | null;
  /** 출고 요청에서 아직 집지 않은 양 — 재고가 없어 피킹 줄이 안 만들어진 양도 들어간다. */
  unpickedRequestQty: number;
  lastTransactionAt: string | null;
  status: MaterialStockStatus;
  unitRequiredQty: number | null;
  requiredQty: number | null;
  regrindQty: number | null;
  shortageQty: number | null;
  producibleQty: number | null;
}

export interface MaterialStockResponse {
  items: MaterialStockView[];
  page: PageMeta;
  counts: { all: number; none: number; short: number; enough: number; notRequired: number; requestShort: number; incoming: number };
  producibleQty: number | null;
}

export interface MaterialStockListing {
  q?: string;
  itemTypeCode?: string[];
  status?: MaterialStockStatus[];
  sort?: string;
  page?: number;
  size?: number;
}

/**
 * 필요량이 0 인 자재는 재고가 없어도 「재고 없음」이 아니다 — 그렇게 두면 실제로 모자란 자재가 그 밑으로 밀린다(사용자 결정 2026-12-25).
 * 재고도 없고 오는 중인 것도 없으면 「재고 없음」이다 — 보유 0 이어도 이동 중이 있으면 곧 들어올 물건이라 없음이 아니다.
 * 부족이면서 재고도 없으면 「재고 없음」이 먼저다.
 */
export function statusOf(row: Pick<MaterialStockView, 'onHandQty' | 'inTransitQty' | 'requiredQty' | 'shortageQty'>): MaterialStockStatus {
  if (row.requiredQty === 0) return 'NOT_REQUIRED';
  if (row.onHandQty === 0 && row.inTransitQty === 0) return 'NONE';
  return row.shortageQty !== null && row.shortageQty > 0 ? 'SHORT' : 'ENOUGH';
}

const SORT_KEYS = {
  itemCode: (row: MaterialStockView) => row.itemCode,
  onHandQty: (row: MaterialStockView) => row.onHandQty,
  availableQty: (row: MaterialStockView) => row.availableQty,
  /** 요청 후 잔량 — 응답 칸은 없다. 화면이 같은 두 칸으로 계산해 보인다. */
  afterRequestQty: (row: MaterialStockView) => row.availableQty - row.unpickedRequestQty,
  openPurchaseQty: (row: MaterialStockView) => row.openPurchaseQty,
  lastTransactionAt: (row: MaterialStockView) => row.lastTransactionAt,
  shortageQty: (row: MaterialStockView) => row.shortageQty,
  producibleQty: (row: MaterialStockView) => row.producibleQty,
} as const;

type SortField = keyof typeof SORT_KEYS;
type Sorter = (a: MaterialStockView, b: MaterialStockView) => number;

const byCode: Sorter = (a, b) => a.itemCode.localeCompare(b.itemCode) || a.itemId - b.itemId;

const URGENCY: Record<MaterialStockStatus, number> = { NONE: 0, SHORT: 1, ENOUGH: 2, NOT_REQUIRED: 3 };

/** 완제품 기준의 기본 순서 — 급한 것부터. 같은 상태 안에서는 만들 수 있는 대수가 적은 자재가 먼저다. */
const byUrgency: Sorter = (a, b) =>
  URGENCY[a.status] - URGENCY[b.status] || compareNullsLast(a.producibleQty, b.producibleQty) || byCode(a, b);

function compareNullsLast(left: number | null, right: number | null): number {
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
  return left - right;
}

/**
 * `sort` 는 계약 enum 이 걸러 온다. 열만 오면 품목코드는 오름차순, 나머지는 내림차순(큰 것 · 최근 것 먼저)이다.
 * 값이 없는 줄은 방향과 상관없이 뒤다 — 「입고 예정을 셀 수 없음」이 0 보다 앞에 서면 가장 많이 오는 자재처럼 보인다.
 */
function sorterOf(sort: string | undefined, finished: boolean): Sorter {
  if (sort === undefined) return finished ? byUrgency : byCode;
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

function matchesText(row: MaterialStockView, q: string | undefined): boolean {
  const needle = q?.trim().toLowerCase() ?? '';
  if (needle === '') return true;
  return [row.itemCode, row.itemName, row.itemSpec ?? ''].some((text) => text.toLowerCase().includes(needle));
}

/**
 * 검색 · 품목 유형 → 건수 → 상태 → 정렬 → 쪽. 건수는 검색 · 품목 유형만 따르고 상태 조건은 따르지 않는다(상태 탭 · 홈 배지의 숫자다).
 * 전체 생산 가능 대수는 검색 · 품목 유형 · 상태 · 쪽과 상관없이 그 완제품의 자재 «전부» 에서 가장 적은 값이다.
 */
export function listed(rows: MaterialStockView[], query: MaterialStockListing, finished: boolean): MaterialStockResponse {
  // 빈 값은 거르지 않는다 — 재고 잔액의 같은 조건과 같다.
  const types = query.itemTypeCode?.filter((code) => code !== '') ?? [];
  const searched = rows.filter((row) => matchesText(row, query.q) && (types.length === 0 || types.includes(row.itemTypeCode)));
  const count = (status: MaterialStockStatus): number => searched.filter((row) => row.status === status).length;
  const shown = searched.filter((row) => query.status === undefined || query.status.includes(row.status)).sort(sorterOf(query.sort, finished));
  const producible = rows.flatMap((row) => (row.producibleQty === null ? [] : [row.producibleQty]));
  const page = pageRequest(query);
  return {
    items: shown.slice(page.skip, page.skip + page.take),
    page: { page: page.page, size: page.size, total: shown.length },
    counts: {
      all: searched.length, none: count('NONE'), short: count('SHORT'), enough: count('ENOUGH'), notRequired: count('NOT_REQUIRED'),
      // 창고 POP 홈의 두 건수 — 상태와 별개라 한 품목이 둘 다에 들 수 있다. 셀 수 없는 입고 예정(null)도 「오는 것이 있다」로 센다.
      requestShort: searched.filter((row) => row.unpickedRequestQty > row.availableQty).length,
      incoming: searched.filter((row) => row.openPurchaseQty !== 0).length,
    },
    producibleQty: producible.length === 0 ? null : Math.min(...producible),
  };
}
