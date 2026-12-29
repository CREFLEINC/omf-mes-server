import {
  DailyProduction,
  availabilityCard,
  chartDays,
  itemGroupProduction,
  oeeCard,
  performanceCard,
  productionCards,
  productionSection,
  productionTrend,
  trailingDays,
} from './dashboard-view';

const day = (value: Partial<DailyProduction> & { day: string }): [string, DailyProduction] => [
  value.day,
  { totalQty: 0, goodQty: 0, ngQty: 0, holdQty: 0, reworkGoodQty: 0, itemGroups: [], ...value },
];

const one = (date: string) => ({ from: date, to: date });

const availability = { plannedMs: 8 * 3_600_000, actualMs: 6 * 3_600_000, equipmentCount: 2, excludedSessionCount: 0 };

describe('dashboard view', () => {
  it('trailingDays 는 기준일을 끝으로 월 경계를 넘는다', () => {
    expect(trailingDays('2026-10-02', 3)).toEqual(['2026-09-30', '2026-10-01', '2026-10-02']);
  });

  it('생산 수량은 전일 대비를 내고, 양품률은 재작업 합격분을 양품으로 옮긴다', () => {
    const byDay = new Map([
      day({ day: '2026-10-15', totalQty: 800 }),
      day({ day: '2026-10-16', totalQty: 1000, goodQty: 900, reworkGoodQty: 50 }),
    ]);
    const [production, yieldRate] = productionCards(byDay, one('2026-10-16'));
    expect(production).toMatchObject({ cardCode: 'PRODUCTION_QTY', value: 1000, deltaRatio: 0.25, valueStatusCode: 'AVAILABLE' });
    expect(yieldRate).toMatchObject({ cardCode: 'YIELD_RATE', value: 95, unit: '%', valueStatusCode: 'AVAILABLE' });
  });

  it('재작업 합격분으로 양품률이 100% 를 넘으면 100 에서 자르고 note 를 붙인다', () => {
    const byDay = new Map([day({ day: '2026-10-16', totalQty: 100, goodQty: 100, reworkGoodQty: 20 })]);
    const [, yieldRate] = productionCards(byDay, one('2026-10-16'));
    expect(yieldRate).toMatchObject({ value: 100, note: '재작업 합격분 포함' });
    const [, exact] = productionCards(new Map([day({ day: '2026-10-16', totalQty: 100, goodQty: 100 })]), one('2026-10-16'));
    expect(exact).toMatchObject({ value: 100 });
    expect(exact).not.toHaveProperty('note');
  });

  it('실적이 없으면 생산 수량은 0, 양품률은 NOT_YET, 전일 실적이 없으면 증감을 비운다', () => {
    const [production, yieldRate] = productionCards(new Map(), one('2026-10-16'));
    expect(production.value).toBe(0);
    expect(production).not.toHaveProperty('deltaRatio');
    expect(yieldRate.valueStatusCode).toBe('NOT_YET');
  });

  it('공장 생산 합은 카드와 같은 총생산이고, NG 는 불량 상태 수량만 센다(재작업 합격분은 양품에만 더한다)', () => {
    const byDay = new Map([
      day({ day: '2026-10-16', totalQty: 1000, goodQty: 880, ngQty: 100, holdQty: 20, reworkGoodQty: 30 }),
    ]);
    const section = productionSection(byDay, one('2026-10-16'));
    expect(section).toMatchObject({ totalQty: 1000, goodQty: 910, ngQty: 100, holdQty: 20 });
    expect(section.defectRate).toBeCloseTo(10, 9);
    expect(productionSection(new Map(), one('2026-10-16'))).toEqual({
      totalQty: 0,
      goodQty: 0,
      ngQty: 0,
      holdQty: 0,
      defectRate: null,
    });
  });

  it('재작업 합격분만 있는 날도 NG 는 음수가 되지 않는다(0), 불량률은 0~100', () => {
    const section = productionSection(
      new Map([day({ day: '2026-10-16', totalQty: 0, goodQty: 0, ngQty: 0, reworkGoodQty: 12 })]),
      one('2026-10-16'),
    );
    expect(section).toEqual({ totalQty: 0, goodQty: 12, ngQty: 0, holdQty: 0, defectRate: null });
    const mixed = productionSection(
      new Map([day({ day: '2026-10-16', totalQty: 100, goodQty: 100, ngQty: 0, reworkGoodQty: 20 })]),
      one('2026-10-16'),
    );
    expect(mixed).toEqual({ totalQty: 100, goodQty: 120, ngQty: 0, holdQty: 0, defectRate: 0 });
  });

  it('추이는 기준일 포함 9일이고 실적 기록 없는 날은 null, 기록은 있는데 합 0 인 날은 0, 라벨은 MM-DD 다', () => {
    const trend = productionTrend(
      new Map([day({ day: '2026-10-14', totalQty: 30 }), day({ day: '2026-10-15', totalQty: 0, reworkGoodQty: 5 })]),
      chartDays(one('2026-10-16')),
      'now',
    );
    expect(trend.points).toHaveLength(9);
    expect(trend.points[0]).toEqual({ label: '10-08', value: null, byItemGroup: [] });
    expect(trend.points[6]).toEqual({ label: '10-14', value: 30, byItemGroup: [] });
    expect(trend.points[7]).toEqual({ label: '10-15', value: 0, byItemGroup: [] });
    expect(trend.points.at(-1)).toEqual({ label: '10-16', value: null, byItemGroup: [] });
    expect(trend).toMatchObject({ seriesName: '일일 생산실적', unit: 'EA', targetValue: null });
  });

  it('기간 조회: 합계는 기간 안의 날, 증감은 바로 앞 같은 길이 기간 대비, 추이는 기간 안 일별이다', () => {
    const byDay = new Map([
      day({ day: '2026-10-11', totalQty: 100 }),
      day({ day: '2026-10-12', totalQty: 100 }),
      day({ day: '2026-10-13', totalQty: 50 }),
      day({ day: '2026-10-14', totalQty: 300, goodQty: 270, ngQty: 30 }),
      day({ day: '2026-10-16', totalQty: 100, goodQty: 90, ngQty: 10 }),
    ]);
    const range = { from: '2026-10-14', to: '2026-10-16' };
    const [production, yieldRate] = productionCards(byDay, range);
    // 직전 같은 길이 = 10-11 ~ 10-13 (250)
    expect(production).toMatchObject({ value: 400, deltaRatio: 0.6 });
    expect(yieldRate.value).toBe(90);
    expect(productionSection(byDay, range)).toMatchObject({ totalQty: 400, ngQty: 40, defectRate: 10 });
    expect(productionTrend(byDay, chartDays(range), 'now').points).toEqual([
      { label: '10-14', value: 300, byItemGroup: [] },
      { label: '10-15', value: null, byItemGroup: [] },
      { label: '10-16', value: 100, byItemGroup: [] },
    ]);
  });

  it('추이의 제품군별 수량 — 공장 사이 같은 품목군을 합치고, 재작업 합격분만 있는 제품군은 뺀다', () => {
    const group = (code: string | null, totalQty: number) => ({
      code, name: code === null ? null : `${code} 이름`, totalQty, goodQty: totalQty + 5, ngQty: 0,
    });
    const byDay = new Map([
      day({
        day: '2026-10-16',
        totalQty: 100,
        itemGroups: [group(null, 60), group('ADT', 10), group('OA', 0), group('ADT', 30)],
      }),
    ]);
    expect(productionTrend(byDay, ['2026-10-16'], 'now').points).toEqual([
      {
        label: '10-16',
        value: 100,
        byItemGroup: [
          { itemGroupCode: 'ADT', itemGroupName: 'ADT 이름', totalQty: 40 },
          { itemGroupCode: null, itemGroupName: null, totalQty: 60 },
        ],
      },
    ]);
  });

  it('시간가동률 = 실제 ÷ 계획, 설비 없는 세션이 있으면 PARTIAL', () => {
    expect(availabilityCard(availability)).toMatchObject({ value: 75, valueStatusCode: 'AVAILABLE' });
    expect(availabilityCard({ ...availability, excludedSessionCount: 3 })).toMatchObject({
      valueStatusCode: 'PARTIAL',
      excludedCount: 3,
    });
  });

  it('시간가동률 NOT_YET 은 까닭 코드를 싣는다 — 세션 없음 · 달력 못 풂 · 계획 0, 값이 있으면 코드 없음', () => {
    expect(availabilityCard({ ...availability, equipmentCount: 0 })).toMatchObject({
      valueStatusCode: 'NOT_YET',
      notYetReasonCode: 'NO_SESSION',
    });
    expect(availabilityCard({ ...availability, plannedMs: null })).toMatchObject({
      valueStatusCode: 'NOT_YET',
      notYetReasonCode: 'CALENDAR_UNRESOLVED',
    });
    expect(availabilityCard({ ...availability, plannedMs: 0 })).toMatchObject({
      valueStatusCode: 'NOT_YET',
      notYetReasonCode: 'NO_PLANNED_TIME',
    });
    expect(availabilityCard(availability)).not.toHaveProperty('notYetReasonCode');
  });

  it('성능가동률은 100% 를 넘으면 100 에서 자르고, C/T 없는 실적이 있으면 PARTIAL', () => {
    // 7h ÷ 6h = 116.67% → 100
    const card = performanceCard({ idealSec: 7 * 3600, includedResultCount: 4, excludedResultCount: 1 }, availability);
    expect(card.value).toBe(100);
    expect(card).toMatchObject({ valueStatusCode: 'PARTIAL', excludedCount: 1, note: '표준 C/T 기준 근사값입니다.' });
    expect(
      performanceCard({ idealSec: 3 * 3600, includedResultCount: 1, excludedResultCount: 0 }, availability).value,
    ).toBeCloseTo(50, 6);
    expect(
      performanceCard({ idealSec: 0, includedResultCount: 0, excludedResultCount: 2 }, availability).valueStatusCode,
    ).toBe('NOT_YET');
  });

  it('OEE = 세 비율의 곱, 하나라도 NOT_YET 이면 NOT_YET, PARTIAL 이 섞이면 PARTIAL', () => {
    const rate = (value: number, valueStatusCode: 'AVAILABLE' | 'PARTIAL' | 'NOT_YET' = 'AVAILABLE') => ({
      cardCode: 'YIELD_RATE' as const,
      label: '',
      value,
      valueStatusCode,
    });
    expect(oeeCard([rate(90), rate(80), rate(50)]).value).toBeCloseTo(36, 6);
    expect(oeeCard([rate(90), rate(80, 'PARTIAL'), rate(50)]).valueStatusCode).toBe('PARTIAL');
    expect(oeeCard([rate(90), rate(0, 'NOT_YET'), rate(50)]).valueStatusCode).toBe('NOT_YET');
  });

  it('OEE 는 100 에서 자른 성능률·양품률로 곱한다 — 100 을 넘지 않는다', () => {
    const performance = performanceCard({ idealSec: 12 * 3600, includedResultCount: 1, excludedResultCount: 0 }, availability);
    const [, yieldRate] = productionCards(
      new Map([day({ day: '2026-10-16', totalQty: 100, goodQty: 100, reworkGoodQty: 30 })]),
      one('2026-10-16'),
    );
    const full = { plannedMs: 6 * 3_600_000, actualMs: 6 * 3_600_000, equipmentCount: 1, excludedSessionCount: 0 };
    expect([performance.value, yieldRate.value]).toEqual([100, 100]);
    expect(oeeCard([availabilityCard(availability), performance, yieldRate]).value).toBeCloseTo(75, 6);
    expect(oeeCard([availabilityCard(full), performance, yieldRate]).value).toBe(100);
  });
  describe('제품군별 생산(itemGroupProduction)', () => {
    const row = (code: string | null, totalQty: number, ngQty: number, goodQty = totalQty - ngQty) => ({
      code,
      name: code === null ? null : `${code} 이름`,
      totalQty,
      goodQty,
      ngQty,
    });

    it('공장 사이 같은 품목군을 합치고, 합하면 공장 생산 합과 같다', () => {
      const groups = itemGroupProduction([row('ADT', 100, 5), row('ESL', 300, 9), row('ADT', 300, 15)]);
      expect(groups.map((group) => [group.itemGroupCode, group.totalQty, group.ngQty])).toEqual([
        ['ADT', 400, 20],
        ['ESL', 300, 9],
      ]);
      expect(groups.reduce((sum, group) => sum + group.totalQty, 0)).toBe(700);
      expect(groups[0].defectRate).toBeCloseTo(5, 9);
    });

    it('품목군 없는 품목은 미분류(null)로 총생산과 관계없이 맨 끝에 온다', () => {
      const groups = itemGroupProduction([row(null, 900, 9), row('OA', 10, 1)]);
      expect(groups.map((group) => group.itemGroupCode)).toEqual(['OA', null]);
      expect(groups[1]).toMatchObject({ itemGroupName: null, totalQty: 900 });
    });

    it('총생산이 같으면 코드 순, 총생산 0(재작업 합격분만)이면 불량률 null', () => {
      const groups = itemGroupProduction([row('B', 10, 0), row('A', 10, 0), row('C', 0, 0, 5)]);
      expect(groups.map((group) => group.itemGroupCode)).toEqual(['A', 'B', 'C']);
      expect(groups[2]).toMatchObject({ goodQty: 5, defectRate: null });
    });
  });
});
