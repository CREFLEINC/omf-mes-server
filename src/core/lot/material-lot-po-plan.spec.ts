import { Prisma } from '@prisma/client';

import type { StockUomTable } from '../bom/stock-uom';
import { issueMaterialLotBatchWithin } from './lot-registry-batch';
import { ensureMaterialLotsWithin, materialLotDefaultsOf, planMaterialLotShares, type PoPlanLine } from './material-lot-po-plan';

jest.mock('./lot-registry-batch', () => ({ issueMaterialLotBatchWithin: jest.fn() }));

/** 피처 014 — P/O 몫 계산(data-model §4 · R-2·R-3). 라인마다 따로 세고 나머지를 올리지 않는다(사용자 2026-12-02). */
describe('planMaterialLotShares', () => {
  const d = (value: number) => new Prisma.Decimal(value);
  const line = (id: number, remaining: number, own?: number): PoPlanLine =>
    ({ purchaseOrderLineId: BigInt(id), remainingQty: d(remaining), ownQty: own === undefined ? undefined : d(own) });
  const shape = (lots: ReturnType<typeof planMaterialLotShares>) =>
    lots.map((lot) => [Number(lot.purchaseOrderLineId), lot.qty.toNumber(), lot.packageCount, lot.qtyPerPackage?.toNumber() ?? null]);
  const packaged = { lotQty: d(100), packageCount: 10 };
  const bare = { lotQty: d(100), packageCount: null };

  it('US1-1 남은 300·크기 100 → 100×3', () => {
    expect(shape(planMaterialLotShares([line(1, 300)], bare))).toEqual([[1, 100, null, null], [1, 100, null, null], [1, 100, null, null]]);
  });

  it('US1-3·Q1 라인 250(11-01)·100(11-05) → 100·100·50 / 100, 나머지 50 은 패키징 5×10', () => {
    expect(shape(planMaterialLotShares([line(1, 250), line(2, 100)], packaged))).toEqual([
      [1, 100, 10, 10], [1, 100, 10, 10], [1, 50, 5, 10], [2, 100, 10, 10],
    ]);
  });

  it('US1-6 나머지 45 는 올리지 않는다 — 100·100·45, 다음 라인은 100 그대로(사용자 2026-12-02)', () => {
    const lots = shape(planMaterialLotShares([line(1, 245), line(2, 100)], packaged));
    expect(lots).toEqual([[1, 100, 10, 10], [1, 100, 10, 10], [1, 45, null, null], [2, 100, 10, 10]]);
    // 라인마다 LOT 합 = 남은 양.
    expect(lots.filter((lot) => lot[0] === 1).reduce((sum, lot) => sum + (lot[1] as number), 0)).toBe(245);
  });

  it('나머지 패키징 — 봉지 크기의 배수면 5×10, 봉지 하나보다 작으면 1×5, 봉지에 낱개가 섞이면 패키징 없음', () => {
    expect(shape(planMaterialLotShares([line(1, 50)], packaged))).toEqual([[1, 50, 5, 10]]);
    expect(shape(planMaterialLotShares([line(1, 105)], packaged))).toEqual([[1, 100, 10, 10], [1, 5, 1, 5]]);
    expect(shape(planMaterialLotShares([line(1, 45)], packaged))).toEqual([[1, 45, null, null]]);
  });

  it('US1-6 FR-004 패키징이 없으면 나머지 45 그대로', () => {
    expect(shape(planMaterialLotShares([line(1, 245)], bare))).toEqual([[1, 100, null, null], [1, 100, null, null], [1, 45, null, null]]);
  });

  it('US1-2 그 라인 몫 자동 LOT 이 남은 양을 덮으면 0, 덜 덮으면 모자란 만큼만', () => {
    expect(planMaterialLotShares([line(1, 250, 250), line(2, 100, 100)], packaged)).toEqual([]);
    expect(shape(planMaterialLotShares([line(1, 250, 200), line(2, 100)], bare))).toEqual([[1, 50, null, null], [2, 100, null, null]]);
  });

  it('R-4 앞쪽만 만든 뒤 다시 계산하면 같은 차례의 나머지가 나온다(쪽 나눔에도 몫이 같다)', () => {
    const lines = [line(1, 245), line(2, 105)];
    const all = shape(planMaterialLotShares(lines, packaged));
    for (let made = 0; made <= all.length; made += 1) {
      const own = (id: number) => all.slice(0, made).filter((lot) => lot[0] === id).reduce((sum, lot) => sum + (lot[1] as number), 0);
      expect(shape(planMaterialLotShares([line(1, 245, own(1)), line(2, 105, own(2))], packaged))).toEqual(all.slice(made));
    }
  });

  it('Q10·FR-009 감량·초과 입고로 자동 LOT 이 남은 양을 넘으면 만들 양 0 — 음수 없음', () => {
    expect(planMaterialLotShares([line(1, 100, 500)], packaged)).toEqual([]);
    expect(planMaterialLotShares([line(1, 0)], packaged)).toEqual([]);
    expect(planMaterialLotShares([line(1, -20)], packaged)).toEqual([]);
  });

  it('US1-6 패키징 count = LOT 당 패키징 수량, qtyPerPackage = qty ÷ count(소수 기본크기도)', () => {
    expect(shape(planMaterialLotShares([line(1, 5)], { lotQty: d(2.5), packageCount: 5 }))).toEqual([
      [1, 2.5, 5, 0.5], [1, 2.5, 5, 0.5],
    ]);
  });

  it('US5-3 T047 봉지당 양 소수(0.5) — 남은 6.3 → 2.5·2.5·1.3, 나머지 1.3 은 올리지 않고 다음 라인도 2.5 그대로', () => {
    expect(shape(planMaterialLotShares([line(1, 6.3), line(2, 2.5)], { lotQty: d(2.5), packageCount: 5 }))).toEqual([
      [1, 2.5, 5, 0.5], [1, 2.5, 5, 0.5], [1, 1.3, null, null], [2, 2.5, 5, 0.5],
    ]);
  });

  it('US5-3 T047 기본크기 10·패키징 4(봉지당 2.5) — 남은 13 → 10·4개, 나머지 3 은 그대로 / 남은 15 → 나머지 5 는 2개', () => {
    expect(shape(planMaterialLotShares([line(1, 13)], { lotQty: d(10), packageCount: 4 }))).toEqual([[1, 10, 4, 2.5], [1, 3, null, null]]);
    expect(shape(planMaterialLotShares([line(1, 15)], { lotQty: d(10), packageCount: 4 }))).toEqual([[1, 10, 4, 2.5], [1, 5, 2, 2.5]]);
  });

  it('뒤 P/O 라인 몫을 먼저 만들어도 앞 라인 몫은 그대로 남는다(사용자 2026-11-30)', () => {
    expect(shape(planMaterialLotShares([line(1, 100), line(2, 100, 100)], bare))).toEqual([[1, 100, null, null]]);
  });

  it('⭐ 줄마다 따로 — 앞 줄 라벨이 남아도 뒤 줄 만들 양은 줄지 않는다(사용자 2026-12-02)', () => {
    // 11-01 라인은 다 받았는데 그 라인 LOT 100 이 남았다 — 예전에는 이 100 이 11-05 라인을 덮어 「남음 100 · 만들 수 0」이 됐다.
    expect(shape(planMaterialLotShares([line(1, 0, 100), line(2, 100), line(3, 100)], bare))).toEqual([[2, 100, null, null], [3, 100, null, null]]);
    // 뒤 라인이 감량으로 넘쳐도 앞 라인 만들 양은 그대로다.
    expect(shape(planMaterialLotShares([line(1, 100), line(2, 100, 150)], bare))).toEqual([[1, 100, null, null]]);
  });

  it('⭐ 기본값이 없으면 라인마다 만들 양 전체가 LOT 하나 — 패키징 없음, 그 라인 몫 LOT 은 뺀다(사용자 2026-12-02)', () => {
    expect(shape(planMaterialLotShares([line(1, 300), line(2, 120.5), line(3, 80, 80), line(4, 50, 20)], null))).toEqual([
      [1, 300, null, null], [2, 120.5, null, null], [4, 30, null, null],
    ]);
  });

  it('FR-006 T049 옛 데이터 — 봉지당 양이 6자리 안에서 떨어지지 않으면(100 ÷ 3) 패키징 없이 만든다', () => {
    expect(shape(planMaterialLotShares([line(1, 250)], { lotQty: d(100), packageCount: 3 }))).toEqual([
      [1, 100, null, null], [1, 100, null, null], [1, 50, null, null],
    ]);
  });
});

describe('materialLotDefaultsOf', () => {
  const table = (conversions: StockUomTable['conversions'] = []): StockUomTable => ({
    stockUomOf: new Map([[7n, 1n]]),
    itemCodeOf: new Map([[7n, 'A']]),
    uoms: new Map([[1n, { code: 'EA', scale: 0 }], [2n, { code: 'ROLL', scale: 0 }]]),
    conversions,
  });
  const item = (overrides: Record<string, unknown> = {}) => ({
    item_id: 7n, default_lot_storage_uom_id: 1n as bigint | null,
    default_production_lot_size: new Prisma.Decimal(100) as Prisma.Decimal | null, default_package_count: 10 as number | null,
    ...overrides,
  });

  it('US1-4 기본 단위나 기본 수량이 없으면 NO_DEFAULT', () => {
    expect(materialLotDefaultsOf(item({ default_lot_storage_uom_id: null }), table())).toEqual({ status: 'NO_DEFAULT' });
    expect(materialLotDefaultsOf(item({ default_production_lot_size: null }), table())).toEqual({ status: 'NO_DEFAULT' });
  });

  it('US1-5 보관 단위 → 기본 단위 환산이 없으면 NO_CONVERSION', () => {
    expect(materialLotDefaultsOf(item({ default_lot_storage_uom_id: 2n }), table())).toEqual({ status: 'NO_CONVERSION' });
  });

  it('FR-004 FR-006 OK — LOT 크기는 기본 단위로 바꾼 값, 패키징 수는 품목 값', () => {
    const converted = materialLotDefaultsOf(item({ default_lot_storage_uom_id: 2n, default_production_lot_size: new Prisma.Decimal(2) }), table([
      { item_id: 7n, from_uom_id: 1n, to_uom_id: 2n, conversion_rate: new Prisma.Decimal('0.01'), effective_from: new Date('2026-01-01') },
    ]));
    expect(converted).toMatchObject({ status: 'OK', defaults: { packageCount: 10 } });
    expect(converted.status === 'OK' && converted.defaults.lotQty.toNumber()).toBe(200);
    expect(materialLotDefaultsOf(item({ default_package_count: null }), table())).toMatchObject({ status: 'OK', defaults: { packageCount: null } });
  });
});

describe('ensureMaterialLotsWithin', () => {
  const issue = issueMaterialLotBatchWithin as jest.MockedFunction<typeof issueMaterialLotBatchWithin>;
  /** `outstanding` = P/O 라인 id → 그 라인 몫 자동 LOT 중 받은 양에 아직 들어가지 않은 합. 남은 라인은 11(250)·12(100). */
  const tx = (outstanding: Record<number, number> = {}, itemDefaults: Record<string, unknown> = {}) => {
    let next = 500n;
    issue.mockReset().mockImplementation(async (_tx, input) => ({
      batchId: 1n, lotIds: Array.from({ length: input.lotCount }, () => (next += 1n)),
    }));
    const plans: unknown[] = [];
    const queries: string[] = [];
    const combo = { supplier_id: 5n, item_id: 7n };
    const client = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        queries.push(sql);
        if (sql.includes('sum(')) {
          return Object.entries(outstanding).map(([lineId, qty]) => ({ purchase_order_line_id: BigInt(lineId), qty: new Prisma.Decimal(qty) }));
        }
        if (!sql.includes('ORDER BY po.order_date')) return [];
        return [
          { ...combo, purchase_order_line_id: 11n, remaining_qty: new Prisma.Decimal(250) },
          { ...combo, purchase_order_line_id: 12n, remaining_qty: new Prisma.Decimal(100) },
        ];
      }),
      item: {
        findMany: jest.fn().mockResolvedValue([{ item_id: 7n, item_code: 'A', base_uom_id: 1n, default_lot_storage_uom_id: 1n,
          default_production_lot_size: new Prisma.Decimal(100), default_package_count: 10, default_package_uom_id: 31n, ...itemDefaults }]),
      },
      uom: { findMany: jest.fn().mockResolvedValue([{ uom_id: 1n, uom_code: 'EA', decimal_scale: 0 }]) },
      item_uom_conversion: { findMany: jest.fn().mockResolvedValue([]) },
      material_lot_po_plan: { createMany: jest.fn(async ({ data }: { data: unknown[] }) => plans.push(...data)) },
    } as unknown as Prisma.TransactionClient;
    return { client, plans, queries };
  };
  const input = { plantId: 3, supplierId: 5, itemId: 7, upTo: 10, businessDate: '2026-11-23' };
  const actor = { channel: 'WEB' as const, appUserId: 9 };

  it('US1-3·Q1 잠근 뒤 라인마다 AUTO 묶음(나머지는 따로), 몫 기록을 라인으로 남긴다', async () => {
    const { client, plans, queries } = tx();
    const result = await ensureMaterialLotsWithin(client, input, actor);

    expect(queries[0]).toContain('pg_advisory_xact_lock');
    expect(issue.mock.calls.map(([, batch, , mode]) => [batch.lotQty, batch.lotCount, batch.package, mode])).toEqual([
      [100, 2, { uomId: 31, count: 10, qtyPerPackage: 10 }, 'AUTO'],
      [50, 1, { uomId: 31, count: 5, qtyPerPackage: 10 }, 'AUTO'],
      [100, 1, { uomId: 31, count: 10, qtyPerPackage: 10 }, 'AUTO'],
    ]);
    expect(plans).toEqual([501n, 502n, 503n, 504n].map((lot_id, index) => ({ lot_id, purchase_order_line_id: index < 3 ? 11n : 12n })));
    expect(result).toEqual({ status: 'OK', createdLotIds: [501n, 502n, 503n, 504n], creatableRemaining: 0 });
  });

  it('US2-1 upTo 개까지만 만들고 남은 수를 알린다, US1-2 덮였으면 만들지 않는다', async () => {
    expect(await ensureMaterialLotsWithin(tx().client, { ...input, upTo: 1 }, actor)).toMatchObject({ createdLotIds: [501n], creatableRemaining: 3 });
    expect(await ensureMaterialLotsWithin(tx({ 11: 250, 12: 100 }).client, input, actor)).toEqual({ status: 'OK', createdLotIds: [], creatableRemaining: 0 });
    expect(issue).not.toHaveBeenCalled();
  });

  it('⭐ 다른 줄 라벨은 세지 않는다 — 닫힌 줄에 남은 라벨·앞 줄에서 넘친 라벨이 있어도 그 줄 몫은 다 만든다(사용자 2026-12-02)', async () => {
    // 닫힌 라인(99)에 남은 자동 LOT 350 — 예전에는 발주일 순으로 남은 라인을 덮어 하나도 만들지 않았다.
    expect((await ensureMaterialLotsWithin(tx({ 99: 350 }).client, input, actor)).createdLotIds).toHaveLength(4);
    // 11 라인 LOT 이 남은 양 250 을 100 넘는다 — 12 라인 몫 100 은 그대로 만든다.
    const { client, plans } = tx({ 11: 350 });
    expect(await ensureMaterialLotsWithin(client, input, actor)).toEqual({ status: 'OK', createdLotIds: [501n], creatableRemaining: 0 });
    expect(plans).toEqual([{ lot_id: 501n, purchase_order_line_id: 12n }]);
  });

  it('⭐ 기본값 없는 품목 — 라인마다 AUTO LOT 하나(패키징 없음)를 만들고 몫 기록을 남긴다, 상태는 NO_DEFAULT 그대로(사용자 2026-12-02)', async () => {
    const { client, plans } = tx({}, { default_lot_storage_uom_id: null, default_production_lot_size: null });
    const result = await ensureMaterialLotsWithin(client, input, actor);
    expect(issue.mock.calls.map(([, batch, , mode]) => [batch.lotQty, batch.lotCount, batch.package, mode])).toEqual([
      [250, 1, null, 'AUTO'], [100, 1, null, 'AUTO'],
    ]);
    expect(plans).toEqual([{ lot_id: 501n, purchase_order_line_id: 11n }, { lot_id: 502n, purchase_order_line_id: 12n }]);
    expect(result).toEqual({ status: 'NO_DEFAULT', createdLotIds: [501n, 502n], creatableRemaining: 0 });
    // 이미 만든 뒤에는 더 만들지 않는다.
    expect(await ensureMaterialLotsWithin(tx({ 11: 250, 12: 100 }, { default_production_lot_size: null }).client, input, actor))
      .toEqual({ status: 'NO_DEFAULT', createdLotIds: [], creatableRemaining: 0 });
  });

  it('P/O 라인을 주면 그 라인 몫만 만든다 — 다른 라인 몫은 남은 수에도 넣지 않는다', async () => {
    const { client, plans } = tx();
    expect(await ensureMaterialLotsWithin(client, { ...input, purchaseOrderLineId: 12 }, actor))
      .toEqual({ status: 'OK', createdLotIds: [501n], creatableRemaining: 0 });
    expect(plans).toEqual([{ lot_id: 501n, purchase_order_line_id: 12n }]);
  });
});
