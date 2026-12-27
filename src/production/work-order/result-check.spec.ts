import { Prisma } from '@prisma/client';

import { checkResult } from './result-check';

jest.mock('./wip-reconcile-load', () => ({ wipReconcileOf: () => null, wipReconcileOfMany: async () => new Map() }));
jest.mock('../../core/material-issue/work-order-issues', () => ({
  ...jest.requireActual<object>('../../core/material-issue/work-order-issues'), workOrderIssueLinesMany: async () => new Map(), cancelPendingLotNosMany: async () => new Map(),
}));
jest.mock('./in-process-inputs', () => ({ inProcessInputLinesMany: async () => new Map() }));
jest.mock('./release-plan', () => ({
  bomComponentsMany: () => [[1n, 3n].map((id) => ({ component_item_id: id, required_qty: new Prisma.Decimal(1), uom_id: id === 1n ? 4n : 5n }))],
}));
jest.mock('./issued-lots', () => ({
  receivedTransfersMany: async () => new Map(),
  loadIssuedLotsMany: async () => new Map([[1n, {
    trackingSystem: false, reconcileTarget: true,
    lots: [6, 3].map((qty, index) => ({
      itemId: BigInt(index + 1), lotId: BigInt(index + 1),
      tally: {
        issued: new Prisma.Decimal(qty), filled: zero, fieldReturn: zero, warehouseReturn: zero, stockReturn: zero,
        transferredIn: zero, transferredOut: zero, scrapped: zero,
      },
    })),
  }]]),
}));

const zero = new Prisma.Decimal(0);
function database(enabled = true, tracking = false, bomId: bigint | null = 1n, inProcessQty?: number, scan = false, inputs: { lot_id: bigint; qty: number; uom_id: bigint }[] = []) {
  const result = {
    work_order_id: 1n, production_result_id: 2n, corrects_production_result_id: null, production_result_lot_allocation: [],
    good_qty: new Prisma.Decimal(3), defect_qty: new Prisma.Decimal(2), hold_qty: new Prisma.Decimal(1),
    scrap_qty: new Prisma.Decimal(1), rework_qty: new Prisma.Decimal(1), _count: { corrected_by_production_results: 0 },
  };
  const empty = { findMany: () => [] };
  const workOrder = {
    work_order_id: 1n, order_qty: new Prisma.Decimal(100), routing_operation: { material_input_managed: scan, process: { material_ready_required: enabled } },
    production_plan: { created_automatically: tracking, bom_id: bomId, bom: { base_qty: new Prisma.Decimal(1) }, production_order: { plant_id: 7n, plant: {} } },
  };
  return {
    work_order: { findUnique: () => workOrder, findMany: () => [workOrder] },
    production_result: { aggregate: () => ({ _sum: result }), findUnique: () => result, findMany: () => [result] },
    lot: empty, work_order_close_adjustment: empty, item_uom_conversion: { findMany: () => [
      { item_id: 1n, from_uom_id: 6n, to_uom_id: 4n, conversion_rate: new Prisma.Decimal(2) },
    ] }, uom: { findMany: () => [{ uom_id: 4n, uom_code: 'KG', decimal_scale: 6 }] },
    item: { findMany: ({ where }: Prisma.itemFindManyArgs) => {
      const items = [1n, 2n, 3n].map((item_id) => ({
        item_id, item_code: String(item_id), item_name: '원료', base_uom_id: item_id === 3n && inProcessQty !== undefined ? 5n : 4n,
        item_type_code: ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'][Number(item_id) - 1], uom: { uom_code: 'KG' },
      }));
      if (!where?.inventory_balance) return items;
      expect(where.inventory_balance.some).toEqual({
        available_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' },
        warehouse: { plant_id: 7n, warehouse_type_code: 'IN_PROCESS', is_active: true },
      });
      return items.filter((item) => item.item_type_code === where.item_type_code && (inProcessQty ?? 0) > 0);
    } },
    $queryRaw: (sql: TemplateStringsArray) => {
      if (sql.join('').includes('material_consumption mc')) return inputs.map((row) => ({ ...row, work_order_id: 1n, item_id: row.lot_id, lot_uom_id: 4n }));
      return sql.join('').includes('regrind_id') ? [{ virgin_id: 1n, regrind_id: 2n }] : [];
    },
  } as unknown as Prisma.TransactionClient;
}

it.each([
  ['설정을 끄면', database(false)],
  ['추적 시스템 연동이면', database(true, true)],
  ['BOM 이 없으면', database(true, false, null)],
] as const)('%s 자재 대조가 없다', async (_name, db) => {
  expect((await checkResult(db, 1n, { goodQty: 1, defectQty: 0 })).materialShortage).toBeNull();
});

it('다섯 수량에 양품·불량을 더하고 재생재 몫을 나눈다 — 환산 불가는 뺀다', async () => {
  expect((await checkResult(database(), 1n, { goodQty: 3, defectQty: 1 })).materialShortage).toMatchObject({ items: [
    { itemId: 1, requiredQty: 8, heldQty: 6, shortageQty: 2 },
    { itemId: 2, requiredQty: 4, heldQty: 3, shortageQty: 1 },
  ] });
});

it('정정은 종전 양품·불량만 빼고 마감 허용량 안의 부족도 알린다', async () => {
  const check = await checkResult(database(), 1n, { goodQty: 6, defectQty: 1 }, 2n);
  expect(check.materialShortage?.items.map((item) => item.shortageQty)).toEqual([0.666667, 0.333333]);
});

it('작업 시작 한 개분까지 있으면 빈 목록이다', async () => {
  expect((await checkResult(database(), 1n, { goodQty: 1, defectQty: 0 }, undefined, 'START')).materialShortage).toEqual({ basis: 'HELD', items: [] });
});

it('보유 0 인 반제품도 재공에 있으면 작업 시작 때만 빼고 원자재·부자재 부족은 남긴다', async () => {
  const db = database(true, false, 1n, 1);
  const qty = { goodQty: 3, defectQty: 1 };
  const original = await checkResult(db, 1n, qty);
  expect(original.materialShortage?.items).toMatchObject([{ itemId: 1 }, { itemId: 2 }, { itemId: 3, heldQty: 0 }]);
  expect(await checkResult(db, 1n, qty, undefined, 'START')).toEqual({
    ...original, materialShortage: { basis: 'HELD', items: original.materialShortage?.items.slice(0, 2) },
  });
});

it('재공 재고가 0 이면 작업 시작 때도 반제품 부족을 알린다', async () => {
  const check = await checkResult(database(true, false, 1n, 0), 1n, { goodQty: 3, defectQty: 1 }, undefined, 'START');
  expect(check.materialShortage?.items.map((item) => item.itemId)).toEqual([1, 2, 3]);
});

it('스캔이 없으면 출고량을 실적 저장 때만 제외한다', async () => {
  const db = database(true, false, 1n, undefined, true);
  const qty = { goodQty: 1, defectQty: 0 };
  expect((await checkResult(db, 1n, qty)).materialShortage).toMatchObject({
    basis: 'INPUT_SCAN', items: [{ heldQty: 0 }, { heldQty: 0 }],
  });
  expect((await checkResult(db, 1n, qty, undefined, 'START')).materialShortage).toEqual({ basis: 'HELD', items: [] });
});

it('투입을 LOT 단위로 환산해 합산하고 잔량을 넘는 스캔은 제외한다', async () => {
  const db = database(true, false, 1n, undefined, true, [
    { lot_id: 1n, qty: 2, uom_id: 6n }, { lot_id: 1n, qty: 1, uom_id: 4n },
    { lot_id: 2n, qty: 10, uom_id: 4n },
  ]);
  expect((await checkResult(db, 1n, { goodQty: 4, defectQty: 0 })).materialShortage).toMatchObject({
    basis: 'INPUT_SCAN', items: [{ heldQty: 5, shortageQty: 3 }, { heldQty: 3, shortageQty: 1 }],
  });
});
