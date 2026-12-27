import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { materialAvailability } from './material-availability';

const d = (value: number | string) => new Prisma.Decimal(value);

/** 수지(재고 KG · BOM GR) · 라벨(재고 EA · BOM EA) · 필름(재고 M2 · BOM SH, 환산 없음). */
function fakeDb(overrides: {
  warehouses?: bigint[]; productionWarehouses?: bigint[]; plant?: unknown; regrindQty?: number; planned?: ReturnType<typeof planned>[];
} = {}) {
  const sums = jest.fn(async (..._values: unknown[]) => [
    { warehouse_id: 10n, item_id: 101n, qty: d(3) },
    { warehouse_id: 20n, item_id: 101n, qty: d(1.5) },
    { warehouse_id: 10n, item_id: 102n, qty: d(50) },
    { warehouse_id: 10n, item_id: 103n, qty: d(999) },
    ...(overrides.regrindQty === undefined ? [] : [{ warehouse_id: 20n, item_id: 109n, qty: d(overrides.regrindQty) }]),
  ]);
  const component = (id: bigint, itemId: bigint, uomId: bigint, qty: number, code: string) => ({
    bom_component_id: id,
    component_item_id: itemId,
    uom_id: uomId,
    required_qty: d(qty),
    bom: { base_qty: d(1) },
    item: { item_code: code, item_name: `${code} 이름` },
  });
  const db = {
    // 수지의 재생재(RESINS · 109) — 짝은 품목 코드 + S 를 묻는 SQL 이다.
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) =>
      (sql.join('').includes('inventory_balance') ? sums(...values) : overrides.regrindQty === undefined ? [] : [{ regrind_id: 109n, virgin_id: 101n }]),
    plant: { findUnique: jest.fn(async () => ('plant' in overrides ? overrides.plant : { timezone_code: 'Asia/Ho_Chi_Minh' })) },
    bom_component: {
      findMany: jest.fn(async () => [
        component(1n, 101n, 2n, 36.7, 'RESIN'),
        component(2n, 102n, 3n, 2, 'LABEL'),
        component(3n, 103n, 5n, 1, 'FILM'),
      ]),
    },
    item: {
      findMany: jest.fn(async () => [
        { item_id: 101n, item_code: 'RESIN', base_uom_id: 1n },
        { item_id: 102n, item_code: 'LABEL', base_uom_id: 3n },
        { item_id: 103n, item_code: 'FILM', base_uom_id: 4n },
      ]),
    },
    uom: {
      findMany: jest.fn(async () => [
        { uom_id: 1n, uom_code: 'KG', decimal_scale: 3 },
        { uom_id: 2n, uom_code: 'GR', decimal_scale: 3 },
        { uom_id: 3n, uom_code: 'EA', decimal_scale: 0 },
        { uom_id: 4n, uom_code: 'M2', decimal_scale: 3 },
        { uom_id: 5n, uom_code: 'SH', decimal_scale: 0 },
      ]),
    },
    item_uom_conversion: { findMany: jest.fn(async () => []) },
    // 자재창고(MATERIAL)와 생산창고(PRODUCTION)를 유형으로 나눠 묻는다.
    warehouse: {
      findMany: jest.fn(async (args: { where: { warehouse_type_code: string } }) =>
        (args.where.warehouse_type_code === 'PRODUCTION' ? (overrides.productionWarehouses ?? [20n, 10n]) : (overrides.warehouses ?? [10n])).map((id) => ({
          warehouse_id: id,
        })),
      ),
    },
    sums,
    material_issue_request_line: { findMany: jest.fn(async () => overrides.planned ?? []) },
  };
  return db as unknown as Prisma.TransactionClient & {
    sums: jest.Mock;
    material_issue_request_line: { findMany: jest.Mock };
  };
}

function planned(lineId: bigint, itemId: bigint, requested: number, picked: number[]) {
  return {
    material_issue_request_line_id: lineId,
    item_id: itemId,
    requested_qty: d(requested),
    material_issue_request: { material_issue_request_id: lineId, source_warehouse_id: 20n, issue_work_date: null, work_order_id: null },
    picking_line: picked.map((qty) => ({ picked_qty: d(qty) })),
  };
}

const body = {
  plantId: 1,
  lines: [
    { bomComponentId: 1, quantity: 120 },
    { bomComponentId: 2, quantity: 25 },
    { bomComponentId: 3, quantity: 10 },
  ],
};

describe('materialAvailability', () => {
  it('배포와 같은 식으로 재고 단위 필요 수량을 내고 자재·생산 창고 가용 합과 견준다', async () => {
    const db = fakeDb();
    const { items } = await materialAvailability(db, body, null);

    expect(items[0]).toMatchObject({
      itemCode: 'RESIN',
      requiredQty: 4404,
      bomUomCode: 'GR',
      stockUomCode: 'KG',
      requiredStockQty: 4.404,
      availableQty: 4.5,
      statusCode: 'ENOUGH',
    });
    expect(items[1]).toMatchObject({ requiredQty: 50, requiredStockQty: 50, availableQty: 50, statusCode: 'ENOUGH' });
    // 창고는 중복 없이 한 번씩 묻는다.
    expect(db.sums.mock.calls[0][0]).toEqual([10n, 20n]);
  });

  it('모자라면 SHORT, 환산이 없으면 비교하지 않고 NOT_COMPARABLE', async () => {
    const { items } = await materialAvailability(fakeDb(), { plantId: 1, lines: [{ bomComponentId: 1, quantity: 200 }, { bomComponentId: 3, quantity: 1 }] }, null);

    expect(items[0]).toMatchObject({ requiredStockQty: 7.34, availableQty: 4.5, statusCode: 'SHORT' });
    expect(items[1]).toMatchObject({ requiredStockQty: null, availableQty: 999, statusCode: 'NOT_COMPARABLE' });
  });

  it('앞선 W/O 출고 요청의 남은 양은 가용에서 빼지 않고 따로 싣되, 판정은 그만큼 빼고 한다', async () => {
    // 라벨 50 중 남은 요청 30 + 5 = 35(12 중 7 집음) → 쓸 수 있는 양 15.
    const db = fakeDb({ planned: [planned(1n, 102n, 30, []), planned(2n, 102n, 12, [7]), planned(3n, 103n, 9999, [])] });
    const lines = [{ bomComponentId: 2, quantity: 8 }, { bomComponentId: 2, quantity: 7.5 }, { bomComponentId: 3, quantity: 1 }, { bomComponentId: 1, quantity: 120 }];
    const { items } = await materialAvailability(db, { plantId: 1, lines }, null);

    expect(items[0]).toMatchObject({ requiredStockQty: 16, availableQty: 50, plannedIssueQty: 35, statusCode: 'SHORT' });
    expect(items[1]).toMatchObject({ requiredStockQty: 15, availableQty: 50, plannedIssueQty: 35, statusCode: 'ENOUGH' });
    expect(items[2]).toMatchObject({ availableQty: 999, plannedIssueQty: 9999, statusCode: 'NOT_COMPARABLE' });
    // 다른 품목의 요청은 상관없다.
    expect(items[3]).toMatchObject({ plannedIssueQty: 0, statusCode: 'ENOUGH' });
    // 창고 보충 요청은 같은 창고들 사이에서 옮길 뿐이라 묻지 않는다.
    expect(db.material_issue_request_line.findMany.mock.calls[0][0].where.material_issue_request).toMatchObject({
      request_type_code: 'WORK_ORDER',
      source_warehouse_id: { in: [10n, 20n] },
    });
  });

  it('앞선 요청이 재고보다 많으면 아무리 적게 필요해도 SHORT', async () => {
    const { items } = await materialAvailability(
      fakeDb({ planned: [planned(1n, 102n, 80, [])] }), { plantId: 1, lines: [{ bomComponentId: 2, quantity: 0.5 }] }, null);

    expect(items[0]).toMatchObject({ requiredStockQty: 1, availableQty: 50, plannedIssueQty: 80, statusCode: 'SHORT' });
  });

  it('재생재 재고는 신재 필요량의 90% 까지 신재 가용에 더한다', async () => {
    const lines = [{ bomComponentId: 1, quantity: 200 }];
    // 필요 7.34 → 재생재 상한 6.606. 신재 4.5 + 재생재 999 중 6.606.
    expect((await materialAvailability(fakeDb({ regrindQty: 999 }), { plantId: 1, lines }, null)).items[0]).toMatchObject({ availableQty: 11.106, statusCode: 'ENOUGH' });
    expect((await materialAvailability(fakeDb({ regrindQty: 1 }), { plantId: 1, lines }, null)).items[0]).toMatchObject({ availableQty: 5.5, statusCode: 'SHORT' });
  });

  it('창고가 없으면 재고를 묻지 않고 가용 0', async () => {
    const db = fakeDb({ warehouses: [], productionWarehouses: [] });
    const { items } = await materialAvailability(db, body, null);

    expect(db.sums).not.toHaveBeenCalled();
    expect(db.material_issue_request_line.findMany).not.toHaveBeenCalled();
    expect(items[1]).toMatchObject({ availableQty: 0, plannedIssueQty: 0, statusCode: 'SHORT' });
  });

  it('없는 공장·구성 행은 400, 범위 밖 공장은 403', async () => {
    await expect(materialAvailability(fakeDb({ plant: null }), body, null)).rejects.toMatchObject({ status: 400 });
    await expect(
      materialAvailability(fakeDb(), { plantId: 1, lines: [{ bomComponentId: 9, quantity: 1 }] }, null),
    ).rejects.toBeInstanceOf(ContractException);
    await expect(materialAvailability(fakeDb(), body, [2n])).rejects.toMatchObject({ status: 403 });
  });
});
