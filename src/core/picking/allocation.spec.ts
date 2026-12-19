import { Prisma } from '@prisma/client';

import { PickingDemand, StockCandidate, allocatePicking } from './allocation';
import { allocateStock } from './picking-generation';

const D = (value: number) => new Prisma.Decimal(value);
const day = (n: number) => new Date(Date.UTC(2026, 8, n));

const demand = (lineNo: number, itemId: bigint, qty: number, uomId = 1n): PickingDemand => ({
  lineNo,
  itemId,
  uomId,
  qty: D(qty),
});

const stock = (over: Partial<StockCandidate> & { warehouseId: bigint; lotId: bigint; qty: number }): StockCandidate => ({
  locationId: over.warehouseId * 10n,
  itemId: 100n,
  uomId: 1n,
  expiryDate: null,
  lotCreatedAt: day(1),
  ...over,
  availableQty: D(over.qty),
});

const shape = (result: ReturnType<typeof allocatePicking>) => ({
  orders: result.orders.map((order) => ({
    warehouseId: order.warehouseId,
    lines: order.lines.map((line) => [line.lineNo, line.itemId, line.lotId, line.plannedQty.toNumber()]),
  })),
  shortages: result.shortages.map((s) => [s.requestLineNo, s.itemId, s.shortQty.toNumber()]),
});

describe('피킹 배정 — LOT 통째 (피처 021 R-3 · FR-003·FR-004)', () => {
  const whole = { wholeLot: true };

  it('R-3 wholeLot — LOT 슬롯(위치 여럿) 전부를 잡는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 10)],
      [
        stock({ warehouseId: 1n, lotId: 11n, locationId: 101n, qty: 30 }),
        stock({ warehouseId: 1n, lotId: 11n, locationId: 102n, qty: 20 }),
        stock({ warehouseId: 1n, lotId: 12n, locationId: 101n, qty: 40, lotCreatedAt: day(2) }),
      ],
      new Set(),
      whole,
    );
    expect(shape(result)).toEqual({ orders: [{ warehouseId: 1n, lines: [[1, 100n, 11n, 30], [2, 100n, 11n, 20]] }], shortages: [] });
  });

  it('US1-1 요청 150 · A 100 · B 100 → A·B 통째 200', () => {
    const result = allocatePicking(
      [demand(1, 100n, 150)],
      [stock({ warehouseId: 1n, lotId: 12n, qty: 100, lotCreatedAt: day(2) }), stock({ warehouseId: 1n, lotId: 11n, qty: 100 })],
      new Set(),
      whole,
    );
    expect(shape(result)).toEqual({ orders: [{ warehouseId: 1n, lines: [[1, 100n, 11n, 100], [2, 100n, 12n, 100]] }], shortages: [] });
  });

  it('US1-3 요청이 LOT 합과 같으면 초과 0 — 다음 LOT 을 잡지 않는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 200)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 100 }),
        stock({ warehouseId: 1n, lotId: 12n, qty: 100, lotCreatedAt: day(2) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 100, lotCreatedAt: day(3) }),
      ],
      new Set(),
      whole,
    );
    expect(result.orders[0].lines.map((line) => [line.lotId, line.plannedQty.toNumber()])).toEqual([[11n, 100], [12n, 100]]);
  });

  it('FR-004 FEFO 품목은 기한 순', () => {
    const result = allocatePicking(
      [demand(1, 100n, 10)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 50, expiryDate: day(20) }),
        stock({ warehouseId: 1n, lotId: 12n, qty: 60, expiryDate: day(10), lotCreatedAt: day(5) }),
      ],
      new Set([100n]),
      whole,
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 12n, 60]]);
  });

  it('FR-005 재고 부족이면 있는 만큼 통째, 남은 수요 반환', () => {
    const result = allocatePicking(
      [demand(1, 100n, 150)],
      [stock({ warehouseId: 1n, lotId: 11n, qty: 100 })],
      new Set(),
      whole,
    );
    expect(shape(result)).toEqual({ orders: [{ warehouseId: 1n, lines: [[1, 100n, 11n, 100]] }], shortages: [[1, 100n, 50]] });
  });

  it('같은 품목 요청 줄이 여럿이면 앞 줄의 남는 양이 뒷 줄을 채운다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 10), demand(2, 100n, 15), demand(3, 100n, 90)],
      [stock({ warehouseId: 1n, lotId: 11n, qty: 100 }), stock({ warehouseId: 1n, lotId: 12n, qty: 100, lotCreatedAt: day(2) })],
      new Set(),
      whole,
    );
    expect(result.orders[0].lines.map((line) => [line.requestLineNo, line.lotId, line.plannedQty.toNumber()])).toEqual([[1, 11n, 100], [3, 12n, 100]]);
    expect(result.shortages).toEqual([]);
  });

  it('wholeLot 없으면 지금 결과와 같다(회귀)', () => {
    const candidates = () => [stock({ warehouseId: 1n, lotId: 11n, qty: 100 }), stock({ warehouseId: 1n, lotId: 12n, qty: 100, lotCreatedAt: day(2) })];
    expect(shape(allocatePicking([demand(1, 100n, 150)], candidates(), new Set()))).toEqual(
      shape(allocatePicking([demand(1, 100n, 150)], candidates(), new Set(), { wholeLot: false })),
    );
    expect(shape(allocatePicking([demand(1, 100n, 150)], candidates(), new Set())).orders[0].lines).toEqual([[1, 100n, 11n, 100], [2, 100n, 12n, 50]]);
  });
});

describe('피킹 배정 (P-12 · 문의 045)', () => {
  it('ⓐ 가용 합이 큰 창고 하나에서만 집고 넘쳐 채우지 않는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 80)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 30 }),
        stock({ warehouseId: 2n, lotId: 21n, qty: 50 }),
      ],
      new Set(),
    );
    expect(shape(result)).toEqual({ orders: [{ warehouseId: 2n, lines: [[1, 100n, 21n, 50]] }], shortages: [[1, 100n, 30]] });
  });

  it('ⓐ 가용 합이 같으면 warehouse_id 가 작은 창고다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 10)],
      [stock({ warehouseId: 9n, lotId: 91n, qty: 40 }), stock({ warehouseId: 3n, lotId: 31n, qty: 40 })],
      new Set(),
    );
    expect(result.orders.map((order) => order.warehouseId)).toEqual([3n]);
  });

  it('ⓒ FIFO — LOT 생성 시각 오름차순으로 나눠 집는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 70)],
      [
        stock({ warehouseId: 1n, lotId: 12n, qty: 50, lotCreatedAt: day(5) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 50, lotCreatedAt: day(2), expiryDate: day(30) }),
      ],
      new Set(),
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 13n, 50], [2, 100n, 12n, 20]]);
  });

  it('ⓒ FEFO — 유효기한 오름차순이고 기한 없는 LOT 은 뒤다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 70)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 50, lotCreatedAt: day(1) }),
        stock({ warehouseId: 1n, lotId: 12n, qty: 50, lotCreatedAt: day(9), expiryDate: day(20) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 10, lotCreatedAt: day(8), expiryDate: day(15) }),
      ],
      new Set([100n]),
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 13n, 10], [2, 100n, 12n, 50], [3, 100n, 11n, 10]]);
  });

  it('선출 끔 — 생성 순서를 보지 않고 가용이 큰 LOT 부터 집는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 3000)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 96, lotCreatedAt: day(1) }),
        stock({ warehouseId: 1n, lotId: 12n, qty: 96, lotCreatedAt: day(1) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 2000, lotCreatedAt: day(2) }),
        stock({ warehouseId: 1n, lotId: 14n, qty: 3000, lotCreatedAt: day(3) }),
      ],
      new Set(),
      { ignoreFifo: true },
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 14n, 3000]]);
  });

  it('선출 끔 — 큰 LOT 으로 모자라면 다음으로 큰 LOT 에서 채운다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 2500)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 96, lotCreatedAt: day(1) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 1000, lotCreatedAt: day(2) }),
        stock({ warehouseId: 1n, lotId: 14n, qty: 2000, lotCreatedAt: day(3) }),
      ],
      new Set(),
      { ignoreFifo: true },
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 14n, 2000], [2, 100n, 13n, 500]]);
  });

  it('선출 끔이어도 FEFO 품목은 기한 순이다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 70)],
      [
        stock({ warehouseId: 1n, lotId: 11n, qty: 500, lotCreatedAt: day(1) }),
        stock({ warehouseId: 1n, lotId: 12n, qty: 50, lotCreatedAt: day(9), expiryDate: day(20) }),
        stock({ warehouseId: 1n, lotId: 13n, qty: 10, lotCreatedAt: day(8), expiryDate: day(15) }),
      ],
      new Set([100n]),
      { ignoreFifo: true },
    );
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 13n, 10], [2, 100n, 12n, 50], [3, 100n, 11n, 10]]);
  });

  it('선출 끔이어도 통째(wholeLot)는 지금 순서다', () => {
    const candidates = [
      stock({ warehouseId: 1n, lotId: 11n, qty: 96, lotCreatedAt: day(1) }),
      stock({ warehouseId: 1n, lotId: 14n, qty: 3000, lotCreatedAt: day(3) }),
    ];
    const off = allocatePicking([demand(1, 100n, 50)], candidates, new Set(), { wholeLot: true, ignoreFifo: true });
    const on = allocatePicking([demand(1, 100n, 50)], candidates, new Set(), { wholeLot: true });
    expect(shape(off)).toEqual(shape(on));
  });

  it('ⓓ 재고가 없으면 라인·헤더 없이 결품만 남는다', () => {
    const result = allocatePicking([demand(1, 100n, 5), demand(2, 200n, 7)], [], new Set());
    expect(shape(result)).toEqual({ orders: [], shortages: [[1, 100n, 5], [2, 200n, 7]] });
  });

  it('창고가 갈리는 품목은 창고별 헤더로 나뉘고 라인 번호는 헤더마다 1부터다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 10), demand(2, 200n, 10), demand(3, 300n, 10)],
      [
        stock({ warehouseId: 2n, lotId: 21n, qty: 10, itemId: 100n }),
        stock({ warehouseId: 1n, lotId: 11n, qty: 10, itemId: 200n }),
        stock({ warehouseId: 2n, lotId: 22n, qty: 10, itemId: 300n }),
      ],
      new Set(),
    );
    expect(shape(result).orders).toEqual([
      { warehouseId: 1n, lines: [[1, 200n, 11n, 10]] },
      { warehouseId: 2n, lines: [[1, 100n, 21n, 10], [2, 300n, 22n, 10]] },
    ]);
  });

  it('같은 품목의 요청 라인이 둘이면 앞 라인이 쓴 나머지에서 집는다', () => {
    const result = allocatePicking(
      [demand(1, 100n, 30), demand(2, 100n, 30)],
      [stock({ warehouseId: 1n, lotId: 11n, qty: 40 })],
      new Set(),
    );
    expect(shape(result)).toEqual({
      orders: [{ warehouseId: 1n, lines: [[1, 100n, 11n, 30], [2, 100n, 11n, 10]] }],
      shortages: [[2, 100n, 20]],
    });
  });

  it('단위가 다른 재고는 후보가 아니다', () => {
    const result = allocatePicking([demand(1, 100n, 5, 2n)], [stock({ warehouseId: 1n, lotId: 11n, qty: 50 })], new Set());
    expect(shape(result)).toEqual({ orders: [], shortages: [[1, 100n, 5]] });
  });
});

describe('배정 후보 창고 — 출발 창고 지정(피처 003 · 확정 항목 5)', () => {
  function fakeDb(fifoLevel: string | null = null) {
    const balances = jest.fn().mockResolvedValue([]);
    const policies = jest.fn().mockResolvedValue(
      fifoLevel === null
        ? []
        : [{ policy_code: 'FIFO_ENFORCEMENT_LEVEL', value_text: fifoLevel, plant_id: 1n, item_id: null, process_id: null, effective_from: day(1) }],
    );
    const db = {
      inventory_balance: { findMany: balances },
      item: { findMany: jest.fn().mockResolvedValue([]) },
      plant: { findUnique: jest.fn().mockResolvedValue({ timezone_code: 'Asia/Ho_Chi_Minh' }) },
      operation_policy: { findMany: policies },
    } as unknown as Prisma.TransactionClient;
    return { db, balances, policies };
  }

  const twoLots = [
    { warehouse_id: 1n, location_id: 10n, lot_id: 11n, item_id: 100n, uom_id: 1n, available_qty: D(96), lot: { expiry_date: null, created_at: day(1) } },
    { warehouse_id: 1n, location_id: 10n, lot_id: 14n, item_id: 100n, uom_id: 1n, available_qty: D(3000), lot: { expiry_date: null, created_at: day(3) } },
  ];

  it('공장의 선출 위반 정책이 OFF 면 큰 LOT 부터 집는다', async () => {
    const { db, balances, policies } = fakeDb('OFF');
    balances.mockResolvedValue(twoLots);
    const result = await allocateStock(db, { plantId: 1n, demands: [demand(1, 100n, 500)] });
    expect(policies.mock.calls[0][0].where.policy_code).toBe('FIFO_ENFORCEMENT_LEVEL');
    expect(shape(result).orders[0].lines).toEqual([[1, 100n, 14n, 500]]);
  });

  it('선출 위반 정책이 없거나 OFF 가 아니면 선입선출이다', async () => {
    for (const level of [null, 'WARN', 'BLOCK']) {
      const { db, balances } = fakeDb(level);
      balances.mockResolvedValue(twoLots);
      const result = await allocateStock(db, { plantId: 1n, demands: [demand(1, 100n, 500)] });
      expect(shape(result).orders[0].lines).toEqual([[1, 100n, 11n, 96], [2, 100n, 14n, 404]]);
    }
  });

  it('warehouseId 를 주면 그 창고만 보고 창고 유형 조건을 쓰지 않는다', async () => {
    const { db, balances } = fakeDb();
    await allocateStock(db, { plantId: 1n, demands: [demand(1, 100n, 5)], warehouseId: 7n });
    expect(balances.mock.calls[0][0].where.warehouse).toEqual({ warehouse_id: 7n, plant_id: 1n, is_active: true });
  });

  it('주지 않으면 지금과 같다 — 공장의 자재 유형 활성 창고', async () => {
    const { db, balances } = fakeDb();
    await allocateStock(db, { plantId: 1n, demands: [demand(1, 100n, 5)] });
    expect(balances.mock.calls[0][0].where.warehouse).toEqual({ plant_id: 1n, warehouse_type_code: 'MATERIAL', is_active: true });
  });
});
