import { Prisma } from '@prisma/client';

import { StockUomTable, toStockUom } from '../../core/bom';
import { MaterialPortion, ProducedLot, compareProductOrder, defectShares, sharesOf } from '../../core/lot';

/**
 * 최종 마감 재료 모으기(피처 017 R-7 · data-model 「읽어서 만드는 값」) — 읽은 행을 품목마다 순서대로 늘어선 재료 덩이로 바꾼다.
 * DB 읽기는 `final-close-load.ts`, 계산(덜어 내기)은 코어 `final-close-matching.ts` 다.
 *
 * - 쓴 양·출고·반납은 재료 LOT 의 재고 단위로 센다. 투입·출고 단위가 LOT 재고 단위와 다르면 환산하고, 환산할 수 없으면 그 LOT 을
 *   매칭에서 빼고 「환산 불가」로 알린다(H1) — 몫은 품목 안 쓴 양 합을 나누므로 단위가 다른 양을 한 합에 더할 수 없다.
 * - 스캔 사용 공정: 쓴 양 = min(투입 스캔 합, 그 W/O 출고 − 그 W/O 반납). 그 W/O 출고가 없는 LOT 이면 투입 스캔 합(G-9).
 * - 스캔 미사용(「자재 투입 스캔」 끔) 공정: 쓴 양 = 출고 − 반납, 순서는 출고 시각.
 * - 쓴 양이 덩이 합보다 적으면 «뒤» 덩이부터 줄인다 — 먼저 쓴 것이 먼저 들어갔다(가정 ②).
 * - 피처 020: 연동 W/O 가 아니면 자재는 공정과 상관없이 출고 순서 + 채움(등록 순서)이고, LOT 마다 반영 반납 + 폐기를 그 LOT 출고
 *   덩이 뒤부터 덜어 낸다(FR-019 · `issueFillMaterials`). 반제품만 투입 스캔·앞 공정 자동 차감이다(FR-020).
 */

export type MaterialSourceCode = 'INPUT' | 'ISSUE' | 'WIP_CHAIN';
export const METHOD_OF: Readonly<Record<MaterialSourceCode, string>> = {
  INPUT: 'FINAL_CLOSE_INPUT_ORDER',
  ISSUE: 'FINAL_CLOSE_ISSUE_ORDER',
  WIP_CHAIN: 'FINAL_CLOSE_WIP_CHAIN',
};

/** 투입 한 줄 또는 출고 한 줄 — 둘 다 같은 모양으로 읽는다. `qty`·`uomId` 는 그 줄의 단위 그대로다. */
export interface SourceRow {
  id: bigint;
  itemId: bigint;
  lotId: bigint;
  lotNo: string;
  lotUomId: bigint;
  qty: Prisma.Decimal;
  uomId: bigint;
  at: Date;
  /** 같은 품목 안 순서의 앞 키 — 관리자 반제품 투입 확인은 1(현장 투입 뒤 · 피처 018 FR-006). 없으면 0. */
  rank?: number;
}

/** 품목 하나의 재료 — 미리보기 수량과 매칭 덩이를 함께 든다. 수량은 모두 재료 LOT 재고 단위다. */
export interface MaterialSummary {
  itemId: bigint;
  uomId: bigint;
  source: MaterialSourceCode;
  issueQty: Prisma.Decimal;
  /** 투입 스캔 합 — 스캔 미사용 공정은 `null`. */
  inputQty: Prisma.Decimal | null;
  returnQty: Prisma.Decimal;
  usedQty: Prisma.Decimal;
  /** 남은 양 = LOT 마다 출고 − 쓴 양 − 반납(0 아래는 0)의 합 — 출고된 LOT 만 센다(G-10). */
  leftoverQty: Prisma.Decimal;
  portions: MaterialPortion[];
  /** 투입·출고 단위를 LOT 재고 단위로 바꿀 수 없어 매칭에서 뺀 LOT(H1). */
  unconvertibleLotNos: string[];
}

/** `qty`(from 단위)를 그 품목의 `to` 단위로 — 바꿀 수 없으면 `null`. */
export type Convert = (itemId: bigint, qty: Prisma.Decimal, fromUomId: bigint, toUomId: bigint) => Prisma.Decimal | null;

/** 그 품목의 `from` 단위 수량을 `to` 단위로 — 품목 환산 → 공통 환산(`core/bom/stock-uom`). */
export function converter(table: StockUomTable): Convert {
  return (itemId, qty, fromUomId, toUomId) => {
    const view: StockUomTable = { ...table, stockUomOf: new Map(table.stockUomOf).set(itemId, toUomId) };
    return toStockUom(view, itemId, fromUomId, qty).stockQty;
  };
}

const ZERO = new Prisma.Decimal(0);
const sum = (values: Iterable<Prisma.Decimal>) => [...values].reduce((acc, value) => acc.plus(value), ZERO);
const byOrder = (a: SourceRow, b: SourceRow) =>
  (a.rank ?? 0) - (b.rank ?? 0) || a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface LotTally { lotNo: string; uomId: bigint; rows: { qty: Prisma.Decimal; row: SourceRow }[]; issue: Prisma.Decimal; broken: boolean }

/** 품목 → LOT → 줄(환산 뒤). 환산이 안 되는 LOT 은 `broken` 이다. */
function tally(rows: readonly SourceRow[], convert: Convert, into: Map<bigint, Map<bigint, LotTally>>, kind: 'rows' | 'issue'): void {
  for (const row of rows) {
    const lots = into.get(row.itemId) ?? new Map<bigint, LotTally>();
    into.set(row.itemId, lots);
    const lot = lots.get(row.lotId) ?? { lotNo: row.lotNo, uomId: row.lotUomId, rows: [], issue: ZERO, broken: false };
    lots.set(row.lotId, lot);
    const qty = row.uomId === row.lotUomId ? row.qty : convert(row.itemId, row.qty, row.uomId, row.lotUomId);
    if (qty === null) { lot.broken = true; continue; }
    if (kind === 'rows') lot.rows.push({ qty, row });
    else lot.issue = lot.issue.plus(qty);
  }
}

/** 쓴 양 `cap` 에 맞춰 뒤 덩이부터 줄인다. */
function capRows(rows: { qty: Prisma.Decimal; row: SourceRow }[], cap: Prisma.Decimal): { qty: Prisma.Decimal; row: SourceRow }[] {
  let excess = sum(rows.map((entry) => entry.qty)).minus(cap);
  const out = rows.map((entry) => ({ ...entry }));
  for (let index = out.length - 1; index >= 0 && excess.greaterThan(0); index -= 1) {
    const cut = Prisma.Decimal.min(excess, out[index].qty);
    out[index].qty = out[index].qty.minus(cut);
    excess = excess.minus(cut);
  }
  return out;
}

function summarize(
  itemId: bigint, lots: Map<bigint, LotTally>, returns: ReadonlyMap<bigint, Prisma.Decimal>, source: MaterialSourceCode,
): MaterialSummary {
  const usable = [...lots.entries()].filter(([, lot]) => !lot.broken);
  const uomId = usable[0]?.[1].uomId ?? [...lots.values()][0].uomId;
  const entries: { qty: Prisma.Decimal; row: SourceRow }[] = [];
  let issueQty = ZERO;
  let inputQty = ZERO;
  let returnQty = ZERO;
  let usedQty = ZERO;
  let leftoverQty = ZERO;
  const broken = [...lots.values()].filter((lot) => lot.broken || lot.uomId !== uomId).map((lot) => lot.lotNo);
  for (const [lotId, lot] of usable) {
    if (lot.uomId !== uomId) continue;
    const returned = returns.get(lotId) ?? ZERO;
    const scanned = sum(lot.rows.map((entry) => entry.qty));
    const net = Prisma.Decimal.max(ZERO, lot.issue.minus(returned));
    // 스캔: 그 W/O 로 출고된 LOT 이면 min(스캔, 출고 − 반납), 출고 없는 LOT 이면 스캔 그대로(G-9). 출고: 출고 − 반납.
    const cap = source === 'ISSUE' ? net : lot.issue.greaterThan(0) ? Prisma.Decimal.min(scanned, net) : scanned;
    entries.push(...capRows(lot.rows, cap));
    issueQty = issueQty.plus(lot.issue);
    inputQty = inputQty.plus(scanned);
    returnQty = returnQty.plus(returned);
    usedQty = usedQty.plus(cap);
    leftoverQty = leftoverQty.plus(Prisma.Decimal.max(ZERO, lot.issue.minus(cap).minus(returned)));
  }
  entries.sort((a, b) => byOrder(a.row, b.row));
  return {
    itemId, uomId, source, issueQty, inputQty: source === 'ISSUE' ? null : inputQty, returnQty, usedQty, leftoverQty,
    portions: entries.filter((entry) => entry.qty.greaterThan(0)).map((entry) => ({ lotId: entry.row.lotId, qty: entry.qty })),
    unconvertibleLotNos: broken,
  };
}

/** 스캔 사용 공정(또는 투입이 시스템 백플러시뿐인 W/O) — 투입 스캔 순서. 출고는 쓴 양 상한·안내에만 쓴다. */
export function inputMaterials(
  inputs: readonly SourceRow[], issues: readonly SourceRow[], returns: ReadonlyMap<bigint, Prisma.Decimal>, convert: Convert,
): MaterialSummary[] {
  const items = new Map<bigint, Map<bigint, LotTally>>();
  tally([...inputs].sort(byOrder), convert, items, 'rows');
  tally(issues, convert, items, 'issue');
  return [...items.entries()].map(([itemId, lots]) => summarize(itemId, lots, returns, 'INPUT'));
}

/** 스캔 미사용 공정 — W/O 출고 시각 순서. 출고 줄이 곧 재료 덩이다. */
export function issueMaterials(
  issues: readonly SourceRow[], returns: ReadonlyMap<bigint, Prisma.Decimal>, convert: Convert,
): MaterialSummary[] {
  const items = new Map<bigint, Map<bigint, LotTally>>();
  const sorted = [...issues].sort(byOrder);
  tally(sorted, convert, items, 'rows');
  tally(sorted, convert, items, 'issue');
  return [...items.entries()].map(([itemId, lots]) => summarize(itemId, lots, returns, 'ISSUE'));
}

/**
 * 피처 020 자재 매칭 재료(FR-019 · state-model §3) — 품목마다 W/O 귀속 출고(출고 순서) 뒤에 채움(등록 순서)을 잇는다.
 * LOT 마다 `cut`(반영 반납 + 사용 후 폐기)만큼 그 LOT 의 출고 덩이를 뒤에서부터 덜어 낸다(`issueMaterials` 의 반납 덜기와 같다).
 * 채움 줄은 LOT 재고 단위다. 방식은 채움도 「출고 순서 · 추정」이다(plan 결정 2).
 */
export function issueFillMaterials(
  issues: readonly SourceRow[], fills: readonly SourceRow[], cut: ReadonlyMap<bigint, Prisma.Decimal>, convert: Convert,
): MaterialSummary[] {
  const summaries = issueMaterials(issues, cut, convert);
  for (const fill of [...fills].sort(byOrder)) {
    let summary = summaries.find((m) => m.itemId === fill.itemId);
    if (summary === undefined) {
      summary = {
        itemId: fill.itemId, uomId: fill.lotUomId, source: 'ISSUE', issueQty: ZERO, inputQty: null, returnQty: ZERO, usedQty: ZERO, leftoverQty: ZERO,
        portions: [], unconvertibleLotNos: [],
      };
      summaries.push(summary);
    }
    summary.portions.push({ lotId: fill.lotId, qty: fill.qty });
    summary.usedQty = summary.usedQty.plus(fill.qty);
  }
  return summaries;
}

/** 실적 한 건(정정 반영 잎) — 배분은 그 실적 또는 처음 배분을 가진 조상(정정 원본)의 것이다. */
export interface ResultFacts {
  goodQty: Prisma.Decimal;
  /** 불량·보류·폐기·재작업 합. */
  otherQty: Prisma.Decimal;
  occurredAt: Date;
  allocations: { lotId: bigint; qty: Prisma.Decimal }[];
}

/**
 * 생산 LOT 과 생산 수량(Σ 배분 양품 + 불량 몫 · R-6), 생산 순서대로. 정정된 실적은 잎의 양을 원본 배분 비율로 나눈다.
 * 배분이 없는 실적은 마지막 생산 LOT 이 받는다. 배분이 하나도 없는 W/O 는 생산 LOT 이 없다.
 */
export function producedLots(results: readonly ResultFacts[], slots: readonly { lotId: bigint; seq: number | null }[]): ProducedLot[] {
  const first = new Map<bigint, Date>();
  for (const result of results) for (const allocation of result.allocations) {
    const seen = first.get(allocation.lotId);
    if (seen === undefined || result.occurredAt < seen) first.set(allocation.lotId, result.occurredAt);
  }
  const seqOf = new Map(slots.map((slot) => [slot.lotId, slot.seq]));
  const order = [...first.keys()]
    .map((lotId) => ({ lotId, seq: seqOf.get(lotId) ?? null, firstAllocatedAt: first.get(lotId) ?? null }))
    .sort(compareProductOrder);
  if (order.length === 0) return [];
  const last = order[order.length - 1].lotId;
  const produced = new Map<bigint, Prisma.Decimal>(order.map((key) => [key.lotId, ZERO]));
  const add = (lotId: bigint, qty: Prisma.Decimal) => produced.set(lotId, (produced.get(lotId) ?? ZERO).plus(qty));
  for (const result of results) {
    const weights = result.allocations.filter((allocation) => allocation.qty.greaterThan(0));
    if (weights.length === 0) { add(last, result.goodQty.plus(result.otherQty)); continue; }
    const good = sharesOf(result.goodQty, weights.map((w) => ({ lotId: w.lotId, producedQty: w.qty })));
    weights.forEach((w, index) => add(w.lotId, good[index]));
    for (const share of defectShares(result.otherQty, weights, last)) add(share.lotId, share.qty);
  }
  return order.map((key) => ({ lotId: key.lotId, producedQty: produced.get(key.lotId) ?? ZERO }));
}
