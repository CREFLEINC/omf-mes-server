import { Span, finishAt, nextWorkAt } from '../line-schedule/schedule';

/** 라인을 이보다 더 늘린 값은 내지 않는다. */
export const MAX_LINE_COUNT = 5;
/** 수량 칸이 소수 6자리다 — 나눗셈 찌꺼기를 모자란 것으로 세지 않는다. */
const QTY_EPSILON = 1e-6;

/** 부품을 만드는 계획 — 예상 시각은 `scheduleLine` 의 것이다. */
export interface PartSupply {
  planId: bigint;
  producedQty: number;
  remainingQty: number;
  /** 남은 수량을 만드는 가동 시간(ms). 표준 C/T 가 없으면 null. */
  remainingMs: number | null;
  endAt: number | null;
  lotSize: number | null;
  spans: readonly Span[];
}

export interface PartLot {
  supply: PartSupply;
  qty: number;
  /** 이 LOT 이 다 차서 조립에 넘어가는 시각 — LOT 크기나 계획의 끝을 모르면 null. */
  at: number | null;
  /** 남은 수량을 만들기 시작해 이 LOT 이 찰 때까지의 가동 시간(ms). */
  workMs: number;
}

/** 부품을 쓰는 조립 계획 — 남은 수량을 `startAt` 부터 고르게 쓴다. */
export interface PartDemand {
  startAt: number;
  requiredQty: number;
  /** 이미 투입하고 아직 안 쓴 양 — 다른 계획이 못 쓴다. */
  heldQty: number;
  /** 부품 하나를 쓰는 조립 가동 시간(ms). */
  msPerPart: number;
  spans: readonly Span[];
}

export interface PartShare {
  stockQty: number;
  /** `before` 는 이 LOT 을 쓰기 전에 다 써야 하는 양. */
  takes: { lot: PartLot; qty: number; before: number }[];
  shortageQty: number;
}

/** 가동 시간 `workMs` 를 `until` 까지 마치는 가장 늦은 시작. 가동 구간보다 더 앞이어야 하면 첫 구간의 시작이다 — 어느 쪽이든 이미 지난 때다. */
export function startBefore(spans: readonly Span[], until: number, workMs: number): number {
  if (workMs <= 0) return until;
  let left = workMs;
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const [start, end] = spans[index];
    const to = Math.min(end, until);
    if (to <= start) continue;
    if (left <= to - start) return to - left;
    left -= to - start;
  }
  return spans.length === 0 ? until : spans[0][0];
}

/** 계획의 남은 수량이 LOT 마다 나오는 시각. 채우던 LOT 은 남은 자리만큼, 마지막 LOT 은 나머지만큼이다. */
export function lotsOf(supply: PartSupply): PartLot[] {
  const { remainingQty, remainingMs, endAt, lotSize, spans } = supply;
  if (remainingQty <= QTY_EPSILON) return [];
  if (lotSize === null || remainingMs === null || endAt === null) return [{ supply, qty: remainingQty, at: null, workMs: remainingMs ?? 0 }];
  // 멈춰 둔 계획은 앞 계획이 끝난 뒤에 잇는다 — 다시 시작하는 때를 끝에서 거꾸로 센다.
  const beginAt = startBefore(spans, endAt, remainingMs);
  const lots: PartLot[] = [];
  let made = 0;
  let room = lotSize - (supply.producedQty % lotSize);
  while (remainingQty - made > QTY_EPSILON) {
    const qty = Math.min(room, remainingQty - made);
    made += qty;
    const workMs = (remainingMs * made) / remainingQty;
    lots.push({ supply, qty, at: finishAt(spans, beginAt, workMs), workMs });
    room = lotSize;
  }
  return lots;
}

/** 부품 하나를 조립 계획들이 나눠 갖는다 — `demands` 순서(먼저 시작하는 계획부터)로, 재고를 먼저 쓰고 먼저 나오는 LOT 을 쓴다. */
export function sharePart(demands: readonly Pick<PartDemand, 'requiredQty' | 'heldQty'>[], stockQty: number, lots: readonly PartLot[]): PartShare[] {
  let stock = stockQty;
  const queue = [...lots].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || 0).map((lot) => ({ lot, left: lot.qty }));
  return demands.map(({ requiredQty, heldQty }) => {
    const held = Math.min(heldQty, requiredQty);
    const fromStock = Math.min(stock, requiredQty - held);
    stock -= fromStock;
    let covered = held + fromStock;
    const share: PartShare = { stockQty: covered, takes: [], shortageQty: 0 };
    while (requiredQty - covered > QTY_EPSILON && queue.length > 0) {
      const qty = Math.min(queue[0].left, requiredQty - covered);
      share.takes.push({ lot: queue[0].lot, qty, before: covered });
      covered += qty;
      queue[0].left -= qty;
      if (queue[0].left <= QTY_EPSILON) queue.shift();
    }
    if (requiredQty - covered > QTY_EPSILON) share.shortageQty = requiredQty - covered;
    return share;
  });
}

/** 조립이 부품 `before` 개를 다 쓰고 다음 것을 집는 시각. */
export function neededAt(demand: PartDemand, before: number): number | null {
  const usedAt = finishAt(demand.spans, demand.startAt, before * demand.msPerPart);
  return usedAt === null ? null : nextWorkAt(demand.spans, usedAt);
}

/**
 * 부품이 끊기지 않는 가장 이른 조립 시작 — LOT 마다 「나오는 시각 ≤ 쓰기 시작하는 시각」 이 되게 한다(사용자 결정 2026-12-29).
 * 부품이 조립보다 느리게 나오면 첫 LOT 만 기다려서는 중간에 끊긴다. 나오는 시각을 모르는 LOT 이 있거나 모자라면 null.
 */
export function earliestStart(demand: PartDemand, share: PartShare, now: number): number | null {
  if (share.shortageQty > 0 || share.takes.some(({ lot }) => lot.at === null)) return null;
  const at = Math.max(now, ...share.takes.map(({ lot, before }) => startBefore(demand.spans, lot.at as number, before * demand.msPerPart)));
  return nextWorkAt(demand.spans, at);
}

/** 조립을 끊지 않으려면 `supply` 가 늦어도 남은 수량을 만들기 시작할 시각 — 이 조립에 주는 LOT 만 본다. */
export function latestSupplyStart(demand: PartDemand, share: PartShare, supply: PartSupply): number | null {
  const limits = share.takes
    .filter(({ lot }) => lot.supply === supply)
    .map(({ lot, before }) => {
      const needed = lot.at === null ? null : neededAt(demand, before);
      return needed === null ? null : startBefore(supply.spans, needed, lot.workMs);
    });
  return limits.length === 0 || limits.includes(null) ? null : Math.min(...(limits as number[]));
}

/** 모자란 부품을 새로 만들 때의 조건 — 라인마다 준비 시간이 든다. */
export interface NewSupply {
  lotSize: number;
  msPerPart: number;
  setupMs: number;
  spans: readonly Span[];
}

/** 모자란 양을 라인 n대가 함께 만들 때 늦어도 준비를 시작할 시각. 첫 LOT 이 나오는 시간은 라인을 늘려도 줄지 않아, 더 늦춰지지 않으면 멈춘다. */
export function latestNewStarts(demand: PartDemand, share: PartShare, make: NewSupply): { lineCount: number; startAt: number }[] {
  const starts: { lineCount: number; startAt: number }[] = [];
  if (share.shortageQty <= 0) return starts;
  const covered = demand.requiredQty - share.shortageQty;
  for (let lineCount = 1; lineCount <= MAX_LINE_COUNT; lineCount += 1) {
    const limits = newLots(share.shortageQty, make, lineCount).map(({ before, workMs }) => {
      const needed = neededAt(demand, covered + before);
      return needed === null ? null : startBefore(make.spans, needed, workMs);
    });
    if (limits.includes(null)) return starts;
    const startAt = startBefore(make.spans, Math.min(...(limits as number[])), make.setupMs);
    if (starts.length > 0 && startAt <= starts[starts.length - 1].startAt) break;
    starts.push({ lineCount, startAt });
  }
  return starts;
}

/** 라인 n대가 LOT 을 번갈아 맡을 때 나오는 순서와 그때까지의 가동 시간. */
function newLots(quantity: number, make: NewSupply, lineCount: number): { before: number; workMs: number }[] {
  const count = Math.ceil(quantity / make.lotSize - QTY_EPSILON);
  const lots = Array.from({ length: count }, (_, index) => {
    const qty = index === count - 1 ? quantity - make.lotSize * (count - 1) : make.lotSize;
    return { qty, workMs: (Math.floor(index / lineCount) * make.lotSize + qty) * make.msPerPart };
  }).sort((a, b) => a.workMs - b.workMs);
  let before = 0;
  return lots.map(({ qty, workMs }) => {
    const lot = { before, workMs };
    before += qty;
    return lot;
  });
}
