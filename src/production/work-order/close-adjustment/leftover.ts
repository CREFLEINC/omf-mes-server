import { Prisma } from '@prisma/client';

import type { FinalCloseReconcile } from '../final-close-load';
import type { IssuedLot } from '../issued-lots';
import { remainingQty } from './close-adjustment-rules';

const ZERO = new Prisma.Decimal(0);

/** 그 품목이 실적 기준으로 남는 양 — 최종 마감 대조의 실제 − 기대, 0 아래는 0. 기대 소모를 구할 수 없으면(환산 불가) `null`. */
export function surplusOf(reconcile: Pick<FinalCloseReconcile, 'rows'>, itemId: bigint): Prisma.Decimal | null {
  const diff = reconcile.rows.find((row) => row.itemId === itemId)?.diffQty;
  return diff === undefined || diff === null ? null : Prisma.Decimal.max(diff, ZERO);
}

/**
 * LOT 마다 남는 양의 기본값(POP 「남은 자재」 단계 · 사용자 결정 2026-12-10) — 품목의 남는 양을 LOT 에 나눈다.
 * LOT 별 실제 소모는 기록이 없어 순서로 짐작한다. 화면 기본값일 뿐 등록·반납을 막는 데 쓰지 않는다.
 * 투입 기록이 없는 LOT(뜯지 않은 봉지)이 먼저 통째로 받는다 — 늦게 출고된 것부터. 나머지는 마지막 투입이 늦은 LOT 부터 받는다
 * (먼저 넣은 봉지는 다 썼다고 본다). 관리자 투입 확인만 있는 LOT 은 투입 시각이 없어 투입한 LOT 의 맨 뒤다.
 * LOT 마다 남은 양을 넘지 않는다. 품목의 남는 양이 `null` 이면 그 품목 LOT 은 값이 없다.
 */
export function leftoverByLot(lots: readonly IssuedLot[], surplus: (itemId: bigint) => Prisma.Decimal | null): Map<bigint, Prisma.Decimal> {
  const used = (lot: IssuedLot) => lot.tally.scanned || lot.tally.confirmed;
  // 시각이 없으면 맨 뒤 — 둘 다 없으면 NaN 이라 다음 기준으로 넘어간다.
  const later = (a: Date | null, b: Date | null) => (b?.getTime() ?? -Infinity) - (a?.getTime() ?? -Infinity);
  const ordered = [...lots].sort((a, b) =>
    Number(used(a)) - Number(used(b))
    || (used(a) ? later(a.lastScannedAt, b.lastScannedAt) : later(a.lastIssuedAt, b.lastIssuedAt))
    || (a.lotId < b.lotId ? 1 : a.lotId > b.lotId ? -1 : 0));
  const rest = new Map<bigint, Prisma.Decimal | null>();
  const result = new Map<bigint, Prisma.Decimal>();
  for (const lot of ordered) {
    if (!rest.has(lot.itemId)) rest.set(lot.itemId, surplus(lot.itemId));
    const left = rest.get(lot.itemId) ?? null;
    if (left === null) continue;
    const take = Prisma.Decimal.min(left, remainingQty(lot.tally));
    result.set(lot.lotId, take);
    rest.set(lot.itemId, left.minus(take));
  }
  return result;
}
