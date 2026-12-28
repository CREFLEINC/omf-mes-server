import { Prisma } from '@prisma/client';

import { ContractException, ErrorItem } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InventoryAdjustmentLineCreate,
  LocationOrg,
  assertCountLinesFree,
  assertSinglePlant,
  itemScopeErrors,
  lineTargetErrors,
  lockLinkedCount,
  resolveLineDimensions,
} from './inventory-adjustment-rules';

const ITEM = 2001;
const OTHER_ITEM = 2002;
const LOT = 3001;
const UOM = 5;
const LOCATION = 4001;
const OTHER_LOCATION = 4002;
const COUNT_LINE = 6001;
const COUNT = 8001;
const OTHER_COUNT = 8002;
const WAREHOUSE = 1001n;
const PLANT = 7n;
const OTHER_PLANT = 8n;

type Row = Record<string, unknown>;

const line = (over: Partial<InventoryAdjustmentLineCreate> = {}): InventoryAdjustmentLineCreate => ({
  locationId: LOCATION,
  itemId: ITEM,
  lotId: LOT,
  adjustmentQty: -3,
  uomId: UOM,
  ...over,
});

interface Seed {
  items?: number[];
  lots?: { lot_id: number; item_id: number }[];
  uoms?: number[];
  locations?: { location_id: number; warehouse_id: bigint; plant_id: bigint }[];
  countLines?: { inventory_count_line_id: number; inventory_count_id: number }[];
}

/** `lineTargetErrors` 가 부르는 다섯 표에만 답하는 최소 prisma 스텁. */
function stub(seed: Seed = {}) {
  const locations = seed.locations ?? [
    { location_id: LOCATION, warehouse_id: WAREHOUSE, plant_id: PLANT },
  ];
  const models: Row = {
    item: { findMany: async () => (seed.items ?? [ITEM]).map((item_id) => ({ item_id })) },
    lot: { findMany: async () => seed.lots ?? [{ lot_id: LOT, item_id: ITEM }] },
    uom: { findMany: async () => (seed.uoms ?? [UOM]).map((uom_id) => ({ uom_id })) },
    location: {
      findMany: async () =>
        locations.map((row) => ({
          location_id: row.location_id,
          warehouse_id: row.warehouse_id,
          is_active: true,
          warehouse: {
            business_unit_id: 2n,
            plant_id: row.plant_id,
            plant: { legal_entity_id: 1n },
          },
        })),
    },
    inventory_count_line: {
      findMany: async () =>
        seed.countLines ?? [{ inventory_count_line_id: COUNT_LINE, inventory_count_id: COUNT }],
    },
  };
  return models as unknown as PrismaService;
}

const run = async (
  lines: InventoryAdjustmentLineCreate[],
  seed: Seed = {},
  array: 'lines' | 'items' = 'lines',
  inventoryCountId: number | null = COUNT,
): Promise<{ errors: ErrorItem[]; orgs: Map<number, LocationOrg> }> => {
  const errors: ErrorItem[] = [];
  const orgs = await lineTargetErrors(stub(seed), lines, array, inventoryCountId, errors);
  return { errors, orgs };
};

const fields = (errors: ErrorItem[]): (string | undefined)[] => errors.map((item) => item.field);

describe('lineTargetErrors — 라인 축 FK 그물', () => {
  it('전건이 실재하면 오류 0 이고 위치 → 조직 축 대응표를 낸다', async () => {
    const { errors, orgs } = await run([line({ inventoryCountLineId: COUNT_LINE })]);

    expect(errors).toHaveLength(0);
    expect(orgs.get(LOCATION)).toEqual({
      legal_entity_id: 1n,
      business_unit_id: 2n,
      plant_id: PLANT,
      warehouse_id: WAREHOUSE,
    });
  });

  it('없는 품목·단위·위치를 각각 짚는다', async () => {
    const { errors } = await run([line({ lotId: null })], { items: [], uoms: [], locations: [] });

    expect(fields(errors)).toEqual(['lines[0].itemId', 'lines[0].uomId', 'lines[0].locationId']);
  });

  it('없는 LOT 을 짚는다', async () => {
    const { errors } = await run([line()], { lots: [] });

    expect(fields(errors)).toEqual(['lines[0].lotId']);
  });

  it('LOT 의 품목이 라인 품목과 다르면 `itemId` 를 짚는다 — 원장 계보가 그 두 축으로 이어진다', async () => {
    const { errors } = await run([line()], { lots: [{ lot_id: LOT, item_id: OTHER_ITEM }] });

    expect(fields(errors)).toEqual(['lines[0].itemId']);
  });

  it('없는 실사 라인을 짚는다', async () => {
    const { errors } = await run([line({ inventoryCountLineId: COUNT_LINE })], { countLines: [] });

    expect(fields(errors)).toEqual(['lines[0].inventoryCountLineId']);
  });

  it('⭐ 실재해도 «남의 실사» 라인이면 짚는다 — I-15 `:close` 의 라인 축 판정이 무너진다', async () => {
    const { errors } = await run([line({ inventoryCountLineId: COUNT_LINE })], {
      countLines: [{ inventory_count_line_id: COUNT_LINE, inventory_count_id: OTHER_COUNT }],
    });

    expect(fields(errors)).toEqual(['lines[0].inventoryCountLineId']);
  });

  it('헤더가 실사를 안 가리키는데 라인이 실사 라인을 짚으면 오류다', async () => {
    const { errors } = await run([line({ inventoryCountLineId: COUNT_LINE })], {}, 'lines', null);

    expect(fields(errors)).toEqual(['lines[0].inventoryCountLineId']);
  });

  it('오류가 짚는 배열 이름이 오퍼레이션마다 다르다 — 치환은 `items` 다', async () => {
    const { errors } = await run([line()], { items: [] }, 'items');

    expect(fields(errors)).toEqual(['items[0].itemId']);
  });

  it('라인이 여럿이면 제 첨자를 짚는다', async () => {
    const { errors } = await run([line(), line({ uomId: 9 })]);

    expect(fields(errors)).toEqual(['lines[1].uomId']);
  });
});

describe('assertSinglePlant — 한 전표는 한 공장이다', () => {
  const orgs = (rows: [number, bigint][]): Map<number, LocationOrg> =>
    new Map(
      rows.map(([locationId, plant_id]) => [
        locationId,
        { legal_entity_id: 1n, business_unit_id: 2n, plant_id, warehouse_id: WAREHOUSE },
      ]),
    );

  it('같은 공장이면 통과한다', () => {
    const errors: ErrorItem[] = [];
    assertSinglePlant(
      [line(), line({ locationId: OTHER_LOCATION })],
      orgs([
        [LOCATION, PLANT],
        [OTHER_LOCATION, PLANT],
      ]),
      'lines',
      errors,
    );

    expect(errors).toHaveLength(0);
  });

  it('두 공장에 걸치면 어긋난 라인을 짚는다', () => {
    const errors: ErrorItem[] = [];
    assertSinglePlant(
      [line(), line({ locationId: OTHER_LOCATION })],
      orgs([
        [LOCATION, PLANT],
        [OTHER_LOCATION, OTHER_PLANT],
      ]),
      'items',
      errors,
    );

    expect(fields(errors)).toEqual(['items[1].locationId']);
  });

  it('위치를 못 찾은 라인이 있으면 판정하지 않는다 — 그 라인의 오류가 이미 서 있다', () => {
    const errors: ErrorItem[] = [];
    assertSinglePlant(
      [line(), line({ locationId: OTHER_LOCATION })],
      orgs([[LOCATION, PLANT]]),
      'lines',
      errors,
    );

    expect(errors).toHaveLength(0);
  });
});

describe('resolveLineDimensions — 잔액 행이 라인의 두 상태 칸을 준다', () => {
  const ORG: LocationOrg = {
    legal_entity_id: 1n,
    business_unit_id: 2n,
    plant_id: PLANT,
    warehouse_id: WAREHOUSE,
  };
  const orgs = new Map<number, LocationOrg>([
    [LOCATION, ORG],
    [OTHER_LOCATION, ORG],
  ]);

  const balance = (over: Row = {}): Row => ({
    ...ORG,
    location_id: BigInt(LOCATION),
    item_id: BigInt(ITEM),
    lot_id: BigInt(LOT),
    quality_status_code: 'NORMAL',
    inventory_status_code: 'AVAILABLE',
    on_hand_qty: new Prisma.Decimal(100),
    ...over,
  });

  /** ⭐ 한 문장으로만 읽는다 — 호출 수를 세어 N+1 로 되돌아가는 것을 막는다. */
  const balances = (rows: Row[]): { prisma: PrismaService; calls: () => number } => {
    let calls = 0;
    const models: Row = {
      inventory_balance: {
        findMany: async () => {
          calls += 1;
          return rows;
        },
      },
    };
    return { prisma: models as unknown as PrismaService, calls: () => calls };
  };

  const reject = async (
    lines: InventoryAdjustmentLineCreate[],
    rows: Row[],
    array: 'lines' | 'items' = 'lines',
  ): Promise<ErrorItem[]> => {
    const { prisma } = balances(rows);
    try {
      await resolveLineDimensions(prisma, lines, orgs, array);
    } catch (error) {
      return (error as ContractException).errors;
    }
    throw new Error('400 이 나야 한다');
  };

  it('1행이면 그 행의 두 코드를 낸다', async () => {
    const { prisma } = balances([balance()]);

    await expect(resolveLineDimensions(prisma, [line()], orgs, 'lines')).resolves.toEqual([
      { qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
    ]);
  });

  it('⭐ 라인이 여럿이어도 잔액을 «한 번만» 읽고 키로 갈라 준다', async () => {
    const { prisma, calls } = balances([
      balance(),
      balance({ location_id: BigInt(OTHER_LOCATION), quality_status_code: 'HOLD' }),
    ]);

    const dimensions = await resolveLineDimensions(
      prisma,
      [line(), line({ locationId: OTHER_LOCATION }), line()],
      orgs,
      'lines',
    );

    expect(calls()).toBe(1);
    expect(dimensions.map((d) => d.qualityStatusCode)).toEqual(['NORMAL', 'HOLD', 'NORMAL']);
  });

  it('LOT 이 널인 라인은 널인 잔액 행에만 붙는다', async () => {
    const { prisma } = balances([balance({ lot_id: null, inventory_status_code: 'BLOCKED' })]);

    const dimensions = await resolveLineDimensions(prisma, [line({ lotId: null })], orgs, 'lines');

    expect(dimensions[0].inventoryStatusCode).toBe('BLOCKED');
  });

  it('0행 · 감(−)은 NEGATIVE_BALANCE 다', async () => {
    const errors = await reject([line({ adjustmentQty: -1 })], []);

    expect(errors[0]).toMatchObject({ field: 'lines[0].locationId', code: 'NEGATIVE_BALANCE' });
  });

  it('0행 · 증(+)은 INVALID 다 — 어느 상태로 넣을지 정할 수 없다', async () => {
    const errors = await reject([line({ adjustmentQty: 5 })], []);

    expect(errors[0]).toMatchObject({ field: 'lines[0].locationId', code: 'INVALID' });
  });

  describe('실사에서 처음 발견된 LOT(#536)', () => {
    const found = (over: Partial<InventoryAdjustmentLineCreate> = {}) => line({ adjustmentQty: 5, inventoryCountLineId: COUNT_LINE, ...over });
    const withLot = (rows: Row[], lot: Row = {}): PrismaService => ({
      inventory_balance: { findMany: async () => rows },
      lot: {
        findMany: async () => [{
          lot_id: BigInt(LOT), lot_no: 'M1', lot_type_code: 'MATERIAL', status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE', ...lot,
        }],
      },
    }) as unknown as PrismaService;

    it('실사 줄의 증(+)은 LOT 판정으로 상태를 정하고, 이동 중 재고만 있어도 같다', async () => {
      await expect(resolveLineDimensions(withLot([]), [found()], orgs, 'lines')).resolves.toEqual([
        { qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      ]);
      await expect(resolveLineDimensions(withLot([balance({ inventory_status_code: 'IN_TRANSIT' })], { status_code: 'DEFECTIVE' }), [found()], orgs, 'lines'))
        .resolves.toEqual([{ qualityStatusCode: 'DEFECTIVE', inventoryStatusCode: 'ON_HOLD' }]);
    });

    it('LOT 없는 실사 줄의 증(+)은 보류로 넣는다', async () => {
      await expect(resolveLineDimensions(withLot([]), [found({ lotId: null })], orgs, 'lines')).resolves.toEqual([
        { qualityStatusCode: 'INSPECTION_PENDING', inventoryStatusCode: 'ON_HOLD' },
      ]);
    });

    it('실사와 이어지지 않은 직접 조정 · 입하 전 LOT 은 그대로 거절한다', async () => {
      const refused = async (prisma: PrismaService, target: InventoryAdjustmentLineCreate) =>
        resolveLineDimensions(prisma, [target], orgs, 'lines').then(() => null, (error: ContractException) => error.errors[0]);

      expect(await refused(withLot([]), line({ adjustmentQty: 5 }))).toMatchObject({ code: 'INVALID' });
      expect(await refused(withLot([]), line({ adjustmentQty: 5, lotId: null }))).toMatchObject({ code: 'INVALID' });
      expect(await refused(withLot([], { lifecycle_status_code: 'WAITING' }), found())).toMatchObject({
        code: 'INVALID', message: '아직 입하되지 않은 LOT입니다. (LOT M1)',
      });
    });
  });

  it('2행 이상이면 INVALID 이고 치환은 `items` 를 짚는다', async () => {
    const errors = await reject(
      [line()],
      [balance(), balance({ inventory_status_code: 'BLOCKED' })],
      'items',
    );

    expect(errors[0]).toMatchObject({ field: 'items[0].locationId', code: 'INVALID' });
  });

  it('재고 이동이 남긴 보유 0 IN_TRANSIT 행은 빼고 남은 행의 상태를 읽는다(#234)', async () => {
    const { prisma } = balances([
      balance({ inventory_status_code: 'IN_TRANSIT', on_hand_qty: new Prisma.Decimal(0) }),
      balance(),
    ]);

    const dimensions = await resolveLineDimensions(prisma, [line()], orgs, 'lines');

    expect(dimensions[0].inventoryStatusCode).toBe('AVAILABLE');
  });
});

describe('itemScopeErrors — 메뉴 범위 밖 품목(#375)', () => {
  const prisma = {
    item: {
      findMany: jest.fn().mockResolvedValue([
        { item_id: BigInt(ITEM), item_type_code: 'RAW_MATERIAL' },
        { item_id: BigInt(OTHER_ITEM), item_type_code: 'FINISHED' },
      ]),
    },
  } as unknown as PrismaService;

  it('범위 밖 품목의 라인만 제 첨자로 짚는다', async () => {
    const errors: ErrorItem[] = [];
    await itemScopeErrors(prisma, [line(), line({ itemId: OTHER_ITEM })], ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL'], 'lines', errors);
    expect(errors).toEqual([
      expect.objectContaining({ field: 'lines[1].itemId', code: 'INVALID', message: '이 메뉴에서 다루지 않는 품목입니다.' }),
    ]);
  });

  it('범위를 비우면 품목을 읽지도 않는다(지금과 같다)', async () => {
    const errors: ErrorItem[] = [];
    const findMany = jest.fn();
    await itemScopeErrors({ item: { findMany } } as unknown as PrismaService, [line()], undefined, 'items', errors);
    expect(findMany).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });
});

describe('lockLinkedCount — 실사 줄을 가리키는 조정은 실사 헤더를 잠근다 (omf-all-around#393)', () => {
  const recorder = () => {
    const calls: { sql: string; values: unknown[] }[] = [];
    const tx = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?').replace(/\s+/g, ' ').trim(), values });
        return [];
      }),
    } as unknown as Pick<Prisma.TransactionClient, '$queryRaw'>;
    return { tx, calls };
  };

  it('실사 줄이 하나라도 있으면 그 실사 헤더를 FOR UPDATE 로 잠근다', async () => {
    const { tx, calls } = recorder();
    await lockLinkedCount(tx, COUNT, [line(), line({ inventoryCountLineId: COUNT_LINE })]);
    expect(calls).toEqual([{
      sql: 'SELECT inventory_count_id FROM inventory.inventory_count WHERE inventory_count_id = ? FOR UPDATE',
      values: [BigInt(COUNT)],
    }]);
  });

  it('실사 축이 없거나 실사 줄을 가리키지 않으면 잠그지 않는다', async () => {
    const { tx, calls } = recorder();
    await lockLinkedCount(tx, null, [line({ inventoryCountLineId: COUNT_LINE })]);
    await lockLinkedCount(tx, COUNT, [line()]);
    expect(calls).toEqual([]);
  });
});

describe('assertCountLinesFree — 실사 줄은 그 줄을 잡은 조정 전표 하나에만(omf-all-around#411 · #451)', () => {
  const txWith = (taken: Row[], requests: Row[] = [], posted: Row[] = []) => {
    const findMany = jest.fn().mockResolvedValue(taken);
    const approvals = jest.fn().mockResolvedValue(requests);
    const queryRaw = jest.fn().mockResolvedValue(posted);
    return {
      tx: {
        inventory_adjustment_line: { findMany },
        approval_request: { findMany: approvals },
        $queryRaw: queryRaw,
      } as unknown as Prisma.TransactionClient,
      findMany,
      queryRaw,
    };
  };
  const postedRow = (no: string): Row => ({
    inventory_count_line_id: BigInt(COUNT_LINE), inventory_adjustment_no: no, item_code: 'ITEM', lot_no: 'LOT-1',
  });
  const taken = (adjustmentId: bigint, no: string): Row => ({
    inventory_count_line_id: BigInt(COUNT_LINE), inventory_adjustment_id: adjustmentId,
    inventory_adjustment: { inventory_adjustment_no: no }, item: { item_code: 'ITEM' }, lot: null,
  });
  const errorOf = (promise: Promise<unknown>) => promise.then(() => null, (caught: unknown) =>
    ((caught as ContractException).getResponse() as { errors: ErrorItem[] }).errors);

  it('실사 줄을 가리키지 않으면 묻지 않는다', async () => {
    const { tx, findMany } = txWith([]);
    await expect(assertCountLinesFree(tx, [line({ inventoryCountLineId: null })], 'lines')).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('치환은 자기 전표를 빼고 등록 상태 전표만 묻고, 결재 전 전표에 담긴 줄은 그 첨자와 전표 번호로 짚는다', async () => {
    const { tx, findMany } = txWith([taken(9n, 'IA-9')]);

    const errors = await errorOf(assertCountLinesFree(
      tx, [line({ inventoryCountLineId: null }), line({ inventoryCountLineId: COUNT_LINE })], 'items', 55,
    ));

    expect(findMany.mock.calls[0][0].where).toMatchObject({
      inventory_count_line_id: { in: [BigInt(COUNT_LINE)] },
      inventory_adjustment: { status_code: 'REGISTERED' },
      inventory_adjustment_id: { not: 55n },
    });
    expect(errors?.[0]).toMatchObject({ field: 'items[1].inventoryCountLineId', code: 'STATE_LOCKED' });
    expect(errors?.[0].message).toContain('IA-9');
  });

  it.each([['PENDING'], ['APPROVED']])('결재가 %s 인 전표도 줄을 잡는다', async (status) => {
    const { tx } = txWith([taken(9n, 'IA-9')], [{ target_id: 9n, status_code: status }]);
    const errors = await errorOf(assertCountLinesFree(tx, [line({ inventoryCountLineId: COUNT_LINE })], 'lines'));
    expect(errors?.[0].message).toContain('IA-9');
  });

  it('반려된 전표도 줄을 잡는다 — 다시 센 수량으로 맞춰 다시 상신하므로 새 전표에 담지 않는다(#451)', async () => {
    const { tx } = txWith([taken(9n, 'IA-9')], [{ target_id: 9n, status_code: 'REJECTED' }]);
    const errors = await errorOf(assertCountLinesFree(tx, [line({ inventoryCountLineId: COUNT_LINE })], 'lines'));
    expect(errors?.[0].message).toContain('IA-9');
  });

  it('센 뒤 반영된 조정이 이미 맞춘 줄은 새 전표에 담지 않는다 — 같은 차이가 두 번 반영된다(#451)', async () => {
    const { tx, queryRaw } = txWith([], [], [postedRow('IA-7')]);

    const errors = await errorOf(assertCountLinesFree(tx, [line({ inventoryCountLineId: COUNT_LINE })], 'items', 55));

    expect(errors).toHaveLength(1);
    expect(errors?.[0]).toMatchObject({ field: 'items[0].inventoryCountLineId', code: 'STATE_LOCKED' });
    expect(errors?.[0].message).toContain('IA-7');
    expect(errors?.[0].message).toContain('ITEM · LOT-1');
    // 차이 조정 목록(varianceLineStates.done)과 같은 조건을 건다.
    const sql = (queryRaw.mock.calls[0][2] as Prisma.Sql).sql;
    expect(sql).toContain("a.status_code = 'POSTED'");
    expect(sql).toContain('a.updated_at >= c.updated_at');
  });

  it('반영된 조정이 있어도 다시 센 줄(조건에 걸리지 않는 줄)은 새 전표에 담는다', async () => {
    const { tx } = txWith([], [], []);
    await expect(assertCountLinesFree(tx, [line({ inventoryCountLineId: COUNT_LINE })], 'lines')).resolves.toBeUndefined();
  });

  it('반려 뒤 다시 올려 결재 중이면 다시 잡는다', async () => {
    const { tx } = txWith([taken(9n, 'IA-9')], [
      { target_id: 9n, status_code: 'REJECTED' }, { target_id: 9n, status_code: 'PENDING' },
    ]);
    const errors = await errorOf(assertCountLinesFree(tx, [line({ inventoryCountLineId: COUNT_LINE })], 'lines'));
    expect(errors).toHaveLength(1);
  });
});
