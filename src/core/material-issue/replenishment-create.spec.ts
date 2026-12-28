import { Prisma } from '@prisma/client';

import { pairKey } from './planned-stock';
import { ReplenishmentLine, planLines, sourceGroups } from './replenishment-create';

const d = (value: number) => new Prisma.Decimal(value);
const line = (itemId: bigint, qty: number, source: bigint): ReplenishmentLine => ({ itemId, uomId: 1n, requestedQty: d(qty), sourceWarehouseId: source });
const qty = (rows: { line: ReplenishmentLine; requested: Prisma.Decimal; shortage: Prisma.Decimal }[]) =>
  rows.map((r) => [r.line.itemId, r.line.sourceWarehouseId, r.requested.toNumber(), r.shortage.toNumber()]);

// 출고 자재 창고 M(1)·N(2), 품목 X(10)·Y(11)·Z(12).
describe('창고 보충 요청 만들기 — 상한·분할 (피처 004)', () => {
  it('출고 자재 창고별로 묶는다 — 창고 번호 순, 중복 없음(FR-007)', () => {
    expect(sourceGroups([line(10n, 1, 2n), line(11n, 1, 1n), line(12n, 1, 2n)])).toEqual([1n, 2n]);
  });

  it('쓸 수 있는 양 = 가용 − 예정 — 요청은 그만큼, 넘는 양은 부족(US1-6)', () => {
    const available = new Map([[pairKey(1n, 10n), d(100)]]);
    const planned = new Map([[pairKey(1n, 10n), d(60)]]);
    const { kept, skipped } = planLines([line(10n, 100, 1n)], available, planned);
    expect(qty(kept)).toEqual([[10n, 1n, 40, 60]]);
    expect(kept[0].freeQty.toNumber()).toBe(40);
    expect(skipped).toEqual([]);
  });

  it('쓸 수 있는 양 이내면 그대로, 부족 0', () => {
    const { kept } = planLines([line(10n, 30, 1n)], new Map([[pairKey(1n, 10n), d(100)]]), new Map());
    expect(qty(kept)).toEqual([[10n, 1n, 30, 0]]);
  });

  it('쓸 수 있는 양이 0 이하인 줄은 건너뛴다 — 예정이 가용을 넘어도 음수로 깎지 않는다(US1-7)', () => {
    const available = new Map([[pairKey(1n, 10n), d(50)], [pairKey(2n, 11n), d(20)]]);
    const planned = new Map([[pairKey(1n, 10n), d(80)]]);
    const { kept, skipped } = planLines([line(10n, 10, 1n), line(11n, 5, 2n), line(12n, 5, 2n)], available, planned);
    expect(qty(kept)).toEqual([[11n, 2n, 5, 0]]);
    expect(skipped.map((s) => [s.line.itemId, s.freeQty.toNumber()])).toEqual([[10n, 0], [12n, 0]]);
  });

  it('모든 줄이 0 이면 만든 줄이 없다 — 부르는 쪽이 409 를 낸다', () => {
    const { kept, skipped } = planLines([line(10n, 10, 1n)], new Map(), new Map());
    expect(kept).toEqual([]);
    expect(skipped).toHaveLength(1);
  });

  it('같은 쌍이 두 줄이면 앞 줄이 먼저 쓰고 뒤 줄은 남은 만큼', () => {
    const { kept, skipped } = planLines([line(10n, 30, 1n), line(10n, 30, 1n)], new Map([[pairKey(1n, 10n), d(40)]]), new Map());
    expect(qty(kept)).toEqual([[10n, 1n, 30, 0], [10n, 1n, 10, 20]]);
    expect(skipped).toEqual([]);
  });
});

describe('창고 보충 요청 — 소포장 맞춤', () => {
  const packages = new Map([[10n, { size: d(100), stockUomId: 1n, packageUomId: null }]]);

  it.each([
    ['재고가 없어도 W/O 몫은 전부', 250, 250, 0, 300, 0],
    ['최소 재고 몫은 있는 만큼 — 재고가 W/O 몫보다 적으면 W/O 몫만', 500, 250, 200, 300, 200],
    ['재고가 W/O 몫보다 많으면 있는 만큼까지', 500, 250, 400, 400, 100],
    ['재고가 넉넉하면 합쳐서', 450, 250, 1000, 500, 0],
  ])('%s', (_, total, demand, stock, requested, shortage) => {
    const { kept } = planLines([{ ...line(10n, total, 1n), demandQty: d(demand) }], new Map([[pairKey(1n, 10n), d(stock)]]), new Map(), packages);
    expect(qty(kept)).toEqual([[10n, 1n, requested, shortage]]);
  });

  it('가용이 넉넉하면 소포장 배수로 맞춰 요청하고 부족은 없다', () => {
    const { kept } = planLines([line(10n, 250, 1n)], new Map([[pairKey(1n, 10n), d(1000)]]), new Map(), packages);
    expect(qty(kept)).toEqual([[10n, 1n, 300, 0]]);
    expect(kept[0].packageQty?.toNumber()).toBe(100);
  });

  it('맞춘 양보다 가용이 작으면 가용까지 — 부족은 필요 수량 기준이라 맞춤 때문에 생기지 않는다', () => {
    const { kept } = planLines([line(10n, 250, 1n)], new Map([[pairKey(1n, 10n), d(280)]]), new Map(), packages);
    expect(qty(kept)).toEqual([[10n, 1n, 280, 0]]);
    expect(kept[0].packageQty?.toNumber()).toBe(100);
  });

  it('가용이 필요 수량보다 작으면 가용까지, 모자란 양만 부족이고 맞춤 표시는 없다', () => {
    const { kept } = planLines([line(10n, 250, 1n)], new Map([[pairKey(1n, 10n), d(200)]]), new Map(), packages);
    expect(qty(kept)).toEqual([[10n, 1n, 200, 50]]);
    expect(kept[0].packageQty ?? null).toBeNull();
  });
});

describe('창고 보충 요청 — 대차 맞춤', () => {
  const units = new Map([[10n, { size: d(24), stockUomId: 1n, packageUomId: null, cart: true }]]);
  const plan = (total: number, demand: number, stock: number) => {
    const [row] = planLines([{ ...line(10n, total, 1n), demandQty: d(demand) }], new Map([[pairKey(1n, 10n), d(stock)]]), new Map(), units).kept;
    return [row.requested.toNumber(), row.shortage.toNumber(), row.fitted, row.packageQty, row.cartLoadQty?.toNumber()];
  };

  it.each([
    ['재고가 넉넉하면 대차 배수', 321, 0, 1000, [336, 0, true, null, 24]],
    ['최소 재고 몫은 있는 만큼까지 — 부족은 생기지 않는다', 321, 0, 330, [330, 0, true, null, 24]],
    ['W/O 몫은 재고가 모자라도 대차 배수', 321, 321, 330, [336, 0, true, null, 24]],
    ['올림이 없어도 대차 수량은 남는다', 336, 0, 1000, [336, 0, false, null, 24]],
  ])('%s', (_, total, demand, stock, expected) => {
    expect(plan(total, demand, stock)).toEqual(expected);
  });
});
