import { Prisma } from '@prisma/client';

import { ACTIVE_RESULT_WHERE, NO_RESULTS, ProgressInput, preIssuedLotsOf, progressOf } from './work-order-progress';

const NOW = new Date('2026-09-06T00:00:00.000Z');

function input(orderQty: number, goodQty: number, overrides: Partial<ProgressInput> = {}): ProgressInput {
  return {
    orderQty: new Prisma.Decimal(orderQty),
    statusCode: 'RELEASED',
    plannedEndAt: null,
    completedAt: null,
    sums: { ...NO_RESULTS, good_qty: new Prisma.Decimal(goodQty) },
    tolerancePct: new Prisma.Decimal(0),
    now: NOW,
    ...overrides,
  };
}

describe('WorkOrderProgress 집계', () => {
  it('progress — achievementRate 분모가 0 이면 키를 생략한다', () => {
    const zero = progressOf(input(0, 0));
    const normal = progressOf(input(100, 95));

    expect(Object.keys(zero)).not.toContain('achievementRate');
    expect(normal.achievementRate).toBeCloseTo(0.95, 10);
    // 나머지 수량 넷은 0 도 «값»으로 낸다 — 키를 생략하지 않는다.
    expect(zero).toMatchObject({ goodQty: 0, defectQty: 0, holdQty: 0, scrapQty: 0, reworkQty: 0 });
  });

  it('progress — 허용 범위가 0 이면 completionJudgmentCode 는 1 만 어긋나도 정상이 아니다', () => {
    expect(progressOf(input(100, 100)).completionJudgmentCode).toBe('NORMAL');
    expect(progressOf(input(100, 99)).completionJudgmentCode).toBe('UNDER');
    expect(progressOf(input(100, 101)).completionJudgmentCode).toBe('OVER');
    // varianceQty 는 지시 − 양품 — 초과면 음수다.
    expect(progressOf(input(100, 101)).varianceQty).toBe(-1);
  });

  it('progress — 허용 범위 % 안은 정상이다 — 경계는 정상에 든다', () => {
    const judge = (orderQty: number, goodQty: number, pct: number) => progressOf(input(orderQty, goodQty, { tolerancePct: new Prisma.Decimal(pct) })).completionJudgmentCode;
    expect([94, 95, 100, 105, 106].map((good) => judge(100, good, 5))).toEqual(['UNDER', 'NORMAL', 'NORMAL', 'NORMAL', 'OVER']);
    // 소수 % · 소수 경계 — 2,688 의 2.5% 는 67.2 다.
    expect([2620, 2621, 2755, 2756].map((good) => judge(2688, good, 2.5))).toEqual(['UNDER', 'NORMAL', 'NORMAL', 'OVER']);
  });

  it('progress — 계획 종료 시각이 없으면 UNDETERMINABLE 이고 ON_TIME 으로 접지 않는다', () => {
    const past = new Date('2026-09-05T00:00:00.000Z');
    expect(progressOf(input(100, 0)).delayStatusCode).toBe('UNDETERMINABLE');
    expect(progressOf(input(100, 0, { plannedEndAt: past })).delayStatusCode).toBe('DELAYED');
    expect(progressOf(input(100, 0, { plannedEndAt: past, completedAt: past })).delayStatusCode).toBe('ON_TIME');
  });

  it('progress — 끝난 W/O(완료·마감·취소)는 계획 종료가 지났거나 비어도 ON_TIME 이다', () => {
    const past = new Date('2026-09-05T00:00:00.000Z');
    for (const statusCode of ['COMPLETED', 'CLOSED', 'CANCELLED']) {
      expect(progressOf(input(100, 0, { statusCode, plannedEndAt: past })).delayStatusCode).toBe('ON_TIME');
      expect(progressOf(input(100, 0, { statusCode })).delayStatusCode).toBe('ON_TIME');
    }
    expect(progressOf(input(100, 0, { statusCode: 'SUSPENDED', plannedEndAt: past })).delayStatusCode).toBe('DELAYED');
  });

  it('preIssuedLots — withResultCount 는 production_result_lot_allocation 유무로 센다', () => {
    expect(preIssuedLotsOf([10n, 11n], [10n])).toEqual({
      slotCount: 2,
      withResultCount: 1,
      withoutResultCount: 1,
    });
    // 슬롯이 0 이면 셋 다 0 이다 — required 라 키를 생략하지 않는다.
    expect(preIssuedLotsOf([], [])).toEqual({ slotCount: 0, withResultCount: 0, withoutResultCount: 0 });
  });
});

describe('누계에서 정정된 원본 제외 (I-7 PR ③)', () => {
  it('누계 — 정정된 원본은 합에서 빠진다', () => {
    // 정정본이 생기면 원본의 역관계에 행이 하나 서므로 `none: {}` 이 거짓이 되어 합에서 빠진다.
    // ⇒ 순효과가 «정정 후 값»이다(계약 ⌜정정(상쇄) 실적이 반영된 값⌝ 를 이 규칙으로 푼다).
    expect(ACTIVE_RESULT_WHERE).toEqual({ corrected_by_production_results: { none: {} } });
  });

  it('누계 — 정정의 정정도 잎 하나만 세어진다', () => {
    // ⛔ 「원본만 센다」(`corrects_production_result_id: null`)가 아니다 — A←B←C 체인에서 그
    //    조건은 폐기된 A 를 남기고 최신값 C 를 버린다. 잎(아무도 안 가리키는 행) 규칙이라 C 뿐이다.
    expect(Object.keys(ACTIVE_RESULT_WHERE)).not.toContain('corrects_production_result_id');
    expect(ACTIVE_RESULT_WHERE.corrected_by_production_results).toEqual({ none: {} });
  });

  it('누계 — 실적 상태로는 거르지 않는다', () => {
    // `PRODUCTION_RESULT_STATUS` 는 폐기 그룹이라 거를 값이 없다 — 조건에 넣으면 조회와 마감이
    // 다른 합을 낸다(I-6 §5-2 · F-6 이 세운 판정 그대로다).
    expect(Object.keys(ACTIVE_RESULT_WHERE)).not.toContain('status_code');
  });
});

describe('마감 사유 추천 (사용자 결정 2026-12-21)', () => {
  const HANOI = { timezone: 'Asia/Ho_Chi_Minh', unfilledLot: false };
  const at = (iso: string) => new Date(iso);
  const suggest = (orderQty: number, goodQty: number, overrides: Partial<ProgressInput>) =>
    progressOf(input(orderQty, goodQty, { reasonBasis: HANOI, ...overrides })).suggestedVarianceReasonCode;

  it('초과면 초과 생산이다 — 날짜와 상관없다', () => {
    expect(suggest(2500, 2700, { plannedEndAt: null })).toBe('OVER_PRODUCTION');
    expect(suggest(2500, 2700, { plannedEndAt: at('2026-12-30T10:00:00.000Z'), now: at('2026-12-21T09:00:00.000Z') })).toBe('OVER_PRODUCTION');
  });

  it('미달이고 채우다 만 LOT 이 있으면 날짜와 상관없이 교대 종료, 초과면 그래도 초과 생산이다', () => {
    const reasonBasis = { ...HANOI, unfilledLot: true };
    const dates = { now: at('2026-12-21T09:00:00.000Z'), plannedEndAt: at('2026-12-22T03:00:00.000Z') };
    expect(suggest(672, 400, { reasonBasis, ...dates })).toBe('SHIFT_END');
    expect(suggest(672, 400, { reasonBasis, plannedEndAt: null })).toBe('SHIFT_END');
    expect(suggest(672, 700, { reasonBasis, ...dates })).toBe('OVER_PRODUCTION');
  });

  it('미달이고 오늘이 계획 종료일 전이면 생산계획 변경, 당일·이후·종료 없음이면 기타다', () => {
    const now = at('2026-12-21T09:00:00.000Z'); // 하노이 12-21 16:00
    expect(suggest(2500, 1000, { now, plannedEndAt: at('2026-12-22T03:00:00.000Z') })).toBe('PLAN_CHANGE');
    expect(suggest(2500, 1000, { now, plannedEndAt: at('2026-12-21T10:00:00.000Z') })).toBe('OTHER');
    expect(suggest(2500, 1000, { now, plannedEndAt: at('2026-12-19T10:00:00.000Z') })).toBe('OTHER');
    expect(suggest(2500, 1000, { now, plannedEndAt: null })).toBe('OTHER');
  });

  it('날짜는 공장 날짜로 가른다 — UTC 로는 전날이어도 하노이로 같은 날이면 기타다', () => {
    // 하노이 12-21 01:00 에 마감 · 계획 종료 하노이 12-21 17:00. UTC 날짜로 읽으면 12-20 < 12-21 이라 계획 변경이 된다.
    expect(suggest(2500, 1000, { now: at('2026-12-20T18:00:00.000Z'), plannedEndAt: at('2026-12-21T10:00:00.000Z') })).toBe('OTHER');
  });

  it('정상이면 키가 없고, 공장 시간대를 주지 않은 집계(목록·실적 응답)에도 키가 없다', () => {
    expect(Object.keys(progressOf(input(2500, 2500, { reasonBasis: HANOI })))).not.toContain('suggestedVarianceReasonCode');
    expect(Object.keys(progressOf(input(2500, 2700)))).not.toContain('suggestedVarianceReasonCode');
  });
});
