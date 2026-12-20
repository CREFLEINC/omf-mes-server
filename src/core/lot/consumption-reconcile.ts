import { Prisma } from '@prisma/client';

import type { WipShortageBlocker } from './wip-reconcile';

/**
 * 최종 마감 소모 대조(피처 020 FR-001~004·022b · state-model §3) — 자재 품목마다 기대 소모와 실제 소모를 견주고 막힘을 가른다.
 *
 * - 기대 = BOM 개당 소모량 × 실적 합(재고 단위, 줄마다 올림 뒤 합 — 호출자가 셈). 재고 단위로 못 바꾸면 `null` → 환산 불가.
 * - 실제 = Σ LOT 남은 양(출고 + 받은 넘김 − 보낸 넘김 − 반영 반납 − 폐기 − 퍼지, 0 아래는 0) + Σ 채움. 반제품은 넣지 않는다(호출자가 거른다).
 * - 판정은 허용 오차 0 이다 — 차이가 0 이 아니면 SURPLUS·SHORTAGE 다. 다만 모자람이 허용량(기대 × 자재 반납 허용 %) 안이면
 *   최종 마감을 막지 않는다(사용자 결정 2026-12-10) — 반납 입고가 허용 % 만큼 더 받으므로 대조도 그만큼 덜 쓴 것을 받는다.
 *   판정 값은 SHORTAGE 그대로 둔다 — 채움은 SHORTAGE 일 때만 받고, 화면은 차이를 그대로 보인다.
 * ⛔ 순수 함수다 — LOT 셈(반영 반납 max·투입 확인 대상)은 호출자가 정해 넘긴다.
 */

export type ReconcileJudgement = 'MATCH' | 'SURPLUS' | 'SHORTAGE' | 'UOM_UNCONVERTIBLE';

/** 자재 LOT 하나의 대조 재료(재고 단위). `unconfirmed` = 투입 확인 대상인데 스캔·확인·채움이 없다. */
export interface ReconcileLot {
  lotNo: string;
  itemId: bigint;
  issued: Prisma.Decimal;
  returned: Prisma.Decimal;
  scrapped: Prisma.Decimal;
  filled: Prisma.Decimal;
  remaining: Prisma.Decimal;
  unconfirmed: boolean;
  /** W/O 자재 넘김(사용자 결정 2026-12-10) — 없으면 0. `remaining` 은 이미 이것을 반영한 값이다. */
  transferredIn?: Prisma.Decimal;
  transferredOut?: Prisma.Decimal;
  /** POP 퍼지(사용자 결정 2026-12-11) — 없으면 0. `remaining` 은 이미 이것을 뺀 값이다. */
  purged?: Prisma.Decimal;
}

export interface ReconcileRow {
  itemId: bigint;
  expectedQty: Prisma.Decimal | null;
  issuedQty: Prisma.Decimal;
  returnedQty: Prisma.Decimal;
  scrappedQty: Prisma.Decimal;
  purgedQty: Prisma.Decimal;
  filledQty: Prisma.Decimal;
  transferredInQty: Prisma.Decimal;
  transferredOutQty: Prisma.Decimal;
  actualQty: Prisma.Decimal;
  diffQty: Prisma.Decimal | null;
  judgement: ReconcileJudgement;
  /** 모자람 허용량 = 기대 × 허용 % — 0 이면 허용 없음. */
  toleranceQty: Prisma.Decimal;
}

export type ReconcileBlocker =
  // 취소를 요청하고 아직 끝나지 않은 출고의 LOT(사용자 결정 2026-12-21) — 아래 셈에서 빠져 있어 맨 앞이다.
  | { code: 'ISSUE_CANCEL_PENDING'; lotNos: string[] }
  | { code: 'CONSUMPTION_MISMATCH'; items: { itemId: bigint; diffQty: Prisma.Decimal | null; judgement: ReconcileJudgement }[] }
  | { code: 'INPUT_UNCONFIRMED'; lotNos: string[] }
  // 현장 반납만 하고 창고가 아직 받지 않은 LOT(사용자 결정 2026-12-20).
  | { code: 'RETURN_NOT_RECEIVED'; lotNos: string[] }
  // 반제품 투입 부족(피처 018 FR-005) — 자재 막힘 뒤에 붙는다(목록 칩 순서 · 출고 취소 대기 → 자재 불일치 → 투입 확인 안 됨 → 반납 미수령 → 반제품 투입 부족).
  | WipShortageBlocker;

const ZERO = new Prisma.Decimal(0);

/**
 * 자재 반납 허용 % — 반납 입고는 실적 기준 남은 양에 기대 사용량 × 이 % 를 더한 만큼까지 받는다(사용자 결정 2026-12-10).
 * ⚠ 정할 화면이 없어 우선 상수다(사용자 지시 「지금은 일단 상수로 10%」). 품목·공장마다 달라야 하면 운영 정책으로 옮긴다.
 */
export const RETURN_TOLERANCE_PCT = new Prisma.Decimal(10);

function judge(expected: Prisma.Decimal | null, actual: Prisma.Decimal): { diff: Prisma.Decimal | null; judgement: ReconcileJudgement } {
  if (expected === null) return { diff: null, judgement: 'UOM_UNCONVERTIBLE' };
  const diff = actual.minus(expected);
  return { diff, judgement: diff.isZero() ? 'MATCH' : diff.greaterThan(0) ? 'SURPLUS' : 'SHORTAGE' };
}

/**
 * 품목마다 대조 줄 — BOM 품목(기대)과 출고·채움 품목을 합친다. BOM 에 없는 품목은 기대 0(US1-4), 출고 없는 BOM 품목은 실제 0.
 * 순서는 BOM 품목(넘긴 순서) 다음 나머지(LOT 이 나온 순서).
 */
export function reconcileRows(
  expected: ReadonlyMap<bigint, Prisma.Decimal | null>, lots: readonly ReconcileLot[], tolerancePct: Prisma.Decimal = ZERO,
): ReconcileRow[] {
  const order = [...expected.keys()];
  for (const lot of lots) if (!order.includes(lot.itemId)) order.push(lot.itemId);
  return order.map((itemId) => {
    const mine = lots.filter((lot) => lot.itemId === itemId);
    const sum = (pick: (lot: ReconcileLot) => Prisma.Decimal) => mine.reduce((acc, lot) => acc.plus(pick(lot)), ZERO);
    const actualQty = sum((lot) => lot.remaining).plus(sum((lot) => lot.filled));
    const expectedQty = expected.has(itemId) ? (expected.get(itemId) ?? null) : ZERO;
    const { diff, judgement } = judge(expectedQty, actualQty);
    return {
      itemId, expectedQty, issuedQty: sum((lot) => lot.issued), returnedQty: sum((lot) => lot.returned), scrappedQty: sum((lot) => lot.scrapped),
      purgedQty: sum((lot) => lot.purged ?? ZERO),
      filledQty: sum((lot) => lot.filled), transferredInQty: sum((lot) => lot.transferredIn ?? ZERO),
      transferredOutQty: sum((lot) => lot.transferredOut ?? ZERO), actualQty, diffQty: diff, judgement,
      toleranceQty: expectedQty === null ? ZERO : expectedQty.times(tolerancePct).dividedBy(100),
    };
  });
}

/** 최종 마감을 막는 사유 — 불일치·환산 불가 품목, 투입 확인 안 된 LOT. 둘 다면 둘 다 싣는다(FR-004). */
export function reconcileBlockers(rows: readonly ReconcileRow[], lots: readonly ReconcileLot[]): ReconcileBlocker[] {
  const blockers: ReconcileBlocker[] = [];
  const mismatched = rows.filter((row) => row.judgement !== 'MATCH' && !withinTolerance(row));
  if (mismatched.length > 0) {
    blockers.push({ code: 'CONSUMPTION_MISMATCH', items: mismatched.map((row) => ({ itemId: row.itemId, diffQty: row.diffQty, judgement: row.judgement })) });
  }
  const unconfirmed = lots.filter((lot) => lot.unconfirmed).map((lot) => lot.lotNo);
  if (unconfirmed.length > 0) blockers.push({ code: 'INPUT_UNCONFIRMED', lotNos: unconfirmed });
  return blockers;
}

/** 허용량 안의 모자람 — 최종 마감을 막지 않는다. */
export function withinTolerance(row: ReconcileRow): boolean {
  return row.judgement === 'SHORTAGE' && row.diffQty !== null && row.diffQty.abs().lessThanOrEqualTo(row.toleranceQty);
}

/** BOM 소요 줄(재고 단위 환산 뒤)을 품목으로 합친다 — 한 줄이라도 환산이 안 되면 그 품목은 `null`(같은 품목 두 줄도 줄마다 올림 뒤 합). */
export function expectedByItem(lines: readonly { itemId: bigint; stockQty: Prisma.Decimal | null }[]): Map<bigint, Prisma.Decimal | null> {
  const expected = new Map<bigint, Prisma.Decimal | null>();
  for (const line of lines) {
    const seen = expected.get(line.itemId);
    expected.set(line.itemId, line.stockQty === null || seen === null ? null : (seen ?? ZERO).plus(line.stockQty));
  }
  return expected;
}
