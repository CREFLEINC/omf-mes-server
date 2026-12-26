import { Prisma } from '@prisma/client';

/**
 * 자동 보충의 판단(피처 004 · research R-10 · FR-030~035) — 순수 함수. 러너가 잔액·예정·진행 중 보충을 읽어 넘긴다.
 */

export type RunLineResult = 'CREATED' | 'SHORTAGE' | 'IN_PROGRESS' | 'NO_SOURCE_STOCK' | 'SOURCE_INACTIVE';

/** 관리 품목의 보충 시점·유지량. 관리 품목이 아니면 없다. */
export interface ManagedRule {
  reorderPointQty: Prisma.Decimal;
  targetQty: Prisma.Decimal;
  sourceActive: boolean;
}

export interface ItemState {
  managed: ManagedRule | null;
  /** 가용 — 피킹이 집을 수 있는 잔액. */
  availableQty: Prisma.Decimal;
  /** 쓸 수 있는 양 = 가용 − 출고 예정 전부(음수일 수 있다). */
  usableQty: Prisma.Decimal;
  /** 들어오는 중 — 이 생산 창고로 오는 활성 창고 보충 요청의 미출고 합. */
  incomingQty: Prisma.Decimal;
  /** 생산일이 3근무일 뒤까지인 배포된 W/O 의 출고 예정. */
  demandQty: Prisma.Decimal;
}

export type ItemDecision =
  /** 채울 것이 없다 — 실행 기록에 행을 남기지 않는다(머리의 검토 수로만 센다). */
  | { kind: 'ABOVE' }
  | { kind: 'SKIP'; result: 'SOURCE_INACTIVE' }
  /** `demandQty` — `qty` 가운데 W/O 출고 예정이 부른 몫. 재고가 없어도 요청한다. */
  | { kind: 'REQUEST'; qty: Prisma.Decimal; demandQty: Prisma.Decimal };

/**
 * 채울 양(사용자 결정 2026-12-09) = 둘 중 큰 쪽.
 * - 출고 예정: 가용 + 들어오는 중 − 출고 예정(3근무일 뒤까지)이 음수면 그만큼.
 * - 관리 품목: 쓸 수 있는 양 + 들어오는 중이 보충 시점 «미만»이면 유지량까지(정확히 같으면 하지 않는다 — US5-3).
 * 들어오는 중을 계산에 넣으므로 진행 중 보충이 있다고 건너뛰지 않는다.
 */
export function decide(item: ItemState): ItemDecision {
  const zero = new Prisma.Decimal(0);
  const demandNeed = item.demandQty.minus(item.availableQty).minus(item.incomingQty);
  const covered = item.usableQty.plus(item.incomingQty);
  const managedNeed = item.managed !== null && covered.lt(item.managed.reorderPointQty) ? item.managed.targetQty.minus(covered) : zero;
  const qty = Prisma.Decimal.max(demandNeed, managedNeed);
  if (qty.lte(0)) return { kind: 'ABOVE' };
  if (item.managed !== null && !item.managed.sourceActive) return { kind: 'SKIP', result: 'SOURCE_INACTIVE' };
  return { kind: 'REQUEST', qty, demandQty: Prisma.Decimal.max(demandNeed, zero) };
}

/** 만든 줄의 결과 — 쓸 수 있는 양이 모자라 줄였으면 부족, 0 이라 못 만들었으면 재고 없음. */
export function createdResult(requested: Prisma.Decimal, shortage: Prisma.Decimal): RunLineResult {
  if (requested.lte(0)) return 'NO_SOURCE_STOCK';
  return shortage.gt(0) ? 'SHORTAGE' : 'CREATED';
}

/** 공장 현지 벽시계 `HH:MM`. */
export function localClock(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant);
}

/** 실행 대상 — 오늘 기록이 없고 현지 시각이 실행 시각 이후(같은 분 포함). `HH:MM` 은 글자 비교가 곧 시각 비교다. */
export function isDue(clock: string, runTime: string, ranToday: boolean): boolean {
  return !ranToday && clock >= runTime;
}
