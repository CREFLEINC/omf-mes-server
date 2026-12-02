import { Prisma } from '@prisma/client';

import { WipQuantity, wipQuantities, wipQuantitySql, wipRemaining } from './wip-lot';

const dec = (value: number | string) => new Prisma.Decimal(value);
const q = (produced: number | string, consumed: number | string, chained: number | string = 0, adjusted: number | string = 0): WipQuantity =>
  ({ produced: dec(produced), consumed: dec(consumed), chained: dec(chained), adjusted: dec(adjusted) });

describe('반제품 남은 수량 (피처 016 FR-011 · 018 FR-001)', () => {
  it('FR-011 — 실적 − 투입이다(실적 100 · 투입 60 → 40)', () => {
    expect(wipRemaining(q(100, 60)).toString()).toBe('40');
  });

  it('FR-011 — 소수도 정확히 뺀다(0.3 − 0.1 = 0.2)', () => {
    expect(wipRemaining(q('0.3', '0.1')).toString()).toBe('0.2');
  });

  it('FR-011 — 투입이 실적보다 많아도(실적 정정 등) 0 아래로 내려가지 않는다', () => {
    expect(wipRemaining(q(50, 60)).toString()).toBe('0');
  });

  it('FR-011 — 실적이 없으면 0 이다', () => {
    expect(wipRemaining(q(0, 0)).toString()).toBe('0');
  });

  it('FR-001 — remaining = produced − consumed − chained + adjusted(실적 100 · 투입 30 · 옛 자동 연결 20 · 조정 −15 → 35)', () => {
    expect(wipRemaining(q(100, 30, 20, -15)).toString()).toBe('35');
  });

  it('FR-001 — 조정은 부호 그대로 더한다(늘리는 조정 +5 는 남은 수량을 늘린다)', () => {
    expect(wipRemaining(q(100, 30, 0, -20)).toString()).toBe('50');
    expect(wipRemaining(q(100, 30, 0, -15)).toString()).toBe('55');
  });

  it('FR-001·SC-004 — 옛 자동 연결·조정이 남은 수량을 넘어도 0 아래로 내려가지 않는다', () => {
    expect(wipRemaining(q(100, 60, 50, -10)).toString()).toBe('0');
  });

  it('LOT 이 없으면 질의하지 않고 빈 결과다', async () => {
    const db = { $queryRaw: jest.fn() };
    expect((await wipQuantities(db as never, [])).size).toBe(0);
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('FR-001 — 질의 행의 넷을 Decimal 로 옮긴다(질의가 없는 값을 0 으로 접는다)', async () => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([{ lot_id: 7n, produced: '100', consumed: '30', chained: '20', adjusted: '-15' }]) };
    const got = (await wipQuantities(db as never, [7n, 7n])).get(7n) as WipQuantity;
    expect([got.produced, got.consumed, got.chained, got.adjusted].map(String)).toEqual(['100', '30', '20', '-15']);
  });

  describe('셈 조각 wipQuantitySql (R-1 — 투입 막기·LOT 조회·목록·후보·옛 자동 연결 상한이 함께 쓴다)', () => {
    const text = wipQuantitySql(Prisma.sql`l.lot_id`).strings.join('?');

    it('FR-001 consumed — 정정된 원 투입은 빼고 길 셋·길 없음을 모두 센다(길 칸으로 거르지 않는다)', () => {
      expect(text).toContain('production.material_consumption');
      expect(text).toContain('corrects_consumption_id');
      expect(text).not.toContain('input_path_code');
    });

    it('FR-007 chained — 계보 중 FINAL_CLOSE_WIP_CHAIN 의 material_qty 만', () => {
      expect(text).toMatch(/SUM\(r\.material_qty\) FROM trace\.lot_relation/);
      expect(text).toContain("r.allocation_method_code = 'FINAL_CLOSE_WIP_CHAIN'");
      expect(wipQuantitySql(Prisma.sql`l.lot_id`).values).toEqual([]);
    });

    it('#376 produced — 재고 직접 등록 반제품만 등록 수량(initial_qty)을 실적 자리에 더한다', () => {
      expect(text).toContain('production.production_result_lot_allocation');
      expect(text).toMatch(/SELECT d\.initial_qty FROM trace\.lot d\s+WHERE d\.lot_id = l\.lot_id AND d\.source_type_code = 'STOCK_DIRECT_REGISTRATION'/);
    });

    it('FR-001 adjusted·remaining — 조정 합과 0 아래 없는 남은 수량 칸을 낸다', () => {
      expect(text).toContain('production.wip_lot_adjustment');
      expect(text).toMatch(/GREATEST\(0,/);
    });
  });
});
