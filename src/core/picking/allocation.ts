import { Prisma } from '@prisma/client';

/**
 * 자재 출고요청 → 피킹 지시 배정(문의 045 해소 · P-12 · 사용자 결정 2026-09-15). 순수 함수다 —
 * 무엇을 후보로 읽을지(창고 유형·품질·보류)는 `picking-generation.ts` 가 정한다.
 *
 * ⓐ 출발 창고: 품목마다 후보 창고 중 **남은 가용 합이 큰** 창고 하나(동률은 `warehouse_id` 작은
 *   쪽). 다른 창고로 넘쳐 채우지 않는다 — 한 품목은 한 창고에서만 집는다.
 * ⓑ 예약을 걸지 않는다 — 여기서 정한 LOT·위치를 라인에 박을 뿐이다.
 * ⓒ 선출: FIFO = LOT 생성 시각 → `lot_id` → `location_id` 오름차순. FEFO 는 앞에 유효기한
 *   오름차순(기한 없음은 뒤)을 둔다. 한 LOT 으로 모자라면 다음 LOT 으로 라인을 나눈다.
 *   `ignoreFifo`(공장의 선출 위반 정책 OFF)면 생성 시각 대신 가용 수량 내림차순이다 — FEFO 기한 순과 통째는 그대로다.
 * ⓓ 결품: 못 채운 양은 라인을 만들지 않고 `shortages` 로만 돌려준다.
 * 같은 품목의 요청 라인이 여럿이면 앞 라인이 쓴 양을 뺀 나머지에서 집는다.
 */

export interface PickingDemand {
  /** 요청 라인 번호 — 결품 보고와 «기출고 되짚기»(P-16)가 둘 다 이 축을 쓴다. */
  lineNo: number;
  itemId: bigint;
  uomId: bigint;
  qty: Prisma.Decimal;
}

export interface StockCandidate {
  warehouseId: bigint;
  locationId: bigint;
  lotId: bigint;
  itemId: bigint;
  uomId: bigint;
  availableQty: Prisma.Decimal;
  expiryDate: Date | null;
  lotCreatedAt: Date;
}

export interface PickingLineDraft {
  lineNo: number;
  itemId: bigint;
  lotId: bigint;
  locationId: bigint;
  uomId: bigint;
  plannedQty: Prisma.Decimal;
  /**
   * 이 라인이 나온 **요청 라인 번호**. 한 요청 라인이 LOT 별로 갈리면 여럿이 같은 값을 문다.
   * 요청 라인 id 는 발행(INSERT) 뒤에야 나므로 번호로 들고 있다가 `writePicking` 이 푼다.
   */
  requestLineNo: number;
}

export interface PickingOrderDraft {
  warehouseId: bigint;
  lines: PickingLineDraft[];
}

export interface PickingShortage {
  requestLineNo: number;
  itemId: bigint;
  shortQty: Prisma.Decimal;
}

export interface PickingAllocation {
  orders: PickingOrderDraft[];
  shortages: PickingShortage[];
}

type Slot = { candidate: StockCandidate; left: Prisma.Decimal };

/**
 * `wholeLot`(피처 021 R-3) — 생산 창고 W/O 출고. LOT 을 고르면 그 창고의 그 LOT 슬롯(위치별) 전부를 잡고, 품목의 남은
 * 요청이 0 이하가 되면 멈춘다. 같은 품목의 뒤 요청 줄은 앞 줄이 더 잡은 양부터 쓴다. 순서(ⓒ)는 같다.
 */
export function allocatePicking(
  demands: PickingDemand[],
  candidates: StockCandidate[],
  fefoItemIds: ReadonlySet<bigint>,
  options: { wholeLot?: boolean; ignoreFifo?: boolean } = {},
): PickingAllocation {
  const slots: Slot[] = candidates.map((candidate) => ({ candidate, left: candidate.availableQty }));
  const linesByWarehouse = new Map<bigint, Omit<PickingLineDraft, 'lineNo'>[]>();
  const shortages: PickingShortage[] = [];
  const surplus = new Map<bigint, Prisma.Decimal>();

  for (const demand of demands) {
    // 배포·출고요청 경로는 재고 단위로 온다(`core/bom` `toStockUom`). 단위가 다른 재고는 수량을 견줄 수 없어 보지 않는다.
    const pool = slots.filter(
      ({ candidate }) => candidate.itemId === demand.itemId && candidate.uomId === demand.uomId,
    );
    const warehouseId = sourceWarehouse(pool);
    const extra = surplus.get(demand.itemId) ?? new Prisma.Decimal(0);
    let need = demand.qty.minus(extra);
    surplus.set(demand.itemId, Prisma.Decimal.max(extra.minus(demand.qty), 0));
    if (warehouseId !== null) {
      const ordered = pool
        .filter(({ candidate }) => candidate.warehouseId === warehouseId)
        .sort((a, b) =>
          options.ignoreFifo === true && options.wholeLot !== true
            ? largestFirst(a.candidate, b.candidate, fefoItemIds.has(demand.itemId))
            : lotOrder(a.candidate, b.candidate, fefoItemIds.has(demand.itemId)),
        );
      let lotInHand: bigint | null = null;
      for (const slot of ordered) {
        // 통째면 잡기 시작한 LOT 의 나머지 위치까지 잡는다 — 같은 LOT 슬롯은 정렬에서 붙어 있다.
        if (need.lte(0) && !(options.wholeLot === true && slot.candidate.lotId === lotInHand)) break;
        const take = options.wholeLot === true ? slot.left : Prisma.Decimal.min(need, slot.left);
        if (take.lte(0)) continue;
        slot.left = slot.left.minus(take);
        need = need.minus(take);
        lotInHand = slot.candidate.lotId;
        const lines = linesByWarehouse.get(warehouseId) ?? [];
        lines.push({
          itemId: demand.itemId,
          lotId: slot.candidate.lotId,
          locationId: slot.candidate.locationId,
          uomId: demand.uomId,
          plannedQty: take,
          requestLineNo: demand.lineNo,
        });
        linesByWarehouse.set(warehouseId, lines);
      }
    }
    if (need.gt(0)) shortages.push({ requestLineNo: demand.lineNo, itemId: demand.itemId, shortQty: need });
    else if (options.wholeLot === true) surplus.set(demand.itemId, need.negated());
  }

  const orders = [...linesByWarehouse.entries()]
    .sort(([a], [b]) => compareIds(a, b))
    .map(([warehouseId, lines]) => ({
      warehouseId,
      lines: lines.map((line, index) => ({ ...line, lineNo: index + 1 })),
    }));
  return { orders, shortages };
}

function sourceWarehouse(pool: Slot[]): bigint | null {
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const { candidate, left } of pool) {
    if (left.lte(0)) continue;
    sums.set(candidate.warehouseId, (sums.get(candidate.warehouseId) ?? new Prisma.Decimal(0)).plus(left));
  }
  let best: [bigint, Prisma.Decimal] | null = null;
  for (const entry of sums) {
    if (best === null || entry[1].gt(best[1]) || (entry[1].eq(best[1]) && entry[0] < best[0])) best = entry;
  }
  return best === null ? null : best[0];
}

export type LotKey = Pick<StockCandidate, 'expiryDate' | 'lotCreatedAt' | 'lotId' | 'locationId'>;

/** 선출 순서(ⓒ) — 출발 창고 동점 가르기(`core/material-issue/source-warehouse.ts`)도 이 키를 쓴다. */
export function lotOrder(a: LotKey, b: LotKey, fefo: boolean): number {
  if (fefo) {
    const byExpiry = compareExpiry(a.expiryDate, b.expiryDate);
    if (byExpiry !== 0) return byExpiry;
  }
  return (
    a.lotCreatedAt.getTime() - b.lotCreatedAt.getTime() ||
    compareIds(a.lotId, b.lotId) ||
    compareIds(a.locationId, b.locationId)
  );
}

function largestFirst(a: StockCandidate, b: StockCandidate, fefo: boolean): number {
  if (fefo) {
    const byExpiry = compareExpiry(a.expiryDate, b.expiryDate);
    if (byExpiry !== 0) return byExpiry;
  }
  return b.availableQty.comparedTo(a.availableQty) || compareIds(a.lotId, b.lotId) || compareIds(a.locationId, b.locationId);
}

function compareExpiry(a: Date | null, b: Date | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a.getTime() - b.getTime();
}

function compareIds(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
