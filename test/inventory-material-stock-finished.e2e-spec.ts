/**
 * 자재별 재고 목록 — 완제품 기준(W-01-07 · 사용자 결정 2026-12-25). 완제품을 맨 끝 자재까지 펼쳐 필요량 · 부족 · 생산 가능 대수를 붙인다.
 *
 * 완제품 FG(BOM 기준 수량 2)의 1대 소요:
 *   X 5(직접 2 + 반제품 SF 를 거쳐 3) · Y 1(SF 를 거쳐) · RES 0.25 KG(250 GR) · FLM 0.00025 KG(0.25 GR)
 *   BX 는 BOX 라 셀 수 없음 · SFO 1(다른 공장에만 BOM)
 *   Z0 · SF0 는 소요량 0 인 줄 — SF0 의 하위 자재 V 는 나오지 않는다.
 * 그 위의 TOP 은 FG 3개와, 단위가 달라(BOX) 펼쳐지지 않는 SF 줄을 갖는다.
 * 재고: 둘째 창고에는 FG 의 자재가 아닌 W 만 있고, V 는 잔액 행만 남고 수량이 0 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey, MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MSF${randomUUID().slice(0, 6)}`;
const code = (key: string): string => `${PREFIX}-${key}`;

interface Row { itemCode: string; [field: string]: unknown }
interface Listing { items: Row[]; page: { total: number }; counts: Record<string, number>; producibleQty: number | null }

describe('자재별 재고 목록 — 완제품 기준 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plant: bigint;
  let second: { warehouseId: bigint; locationId: bigint };
  const item: Record<string, bigint> = {};
  const uom: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: code('R') } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-07' } });
    for (const row of await prisma.uom.findMany({ where: { uom_code: { in: ['KG', 'GR', 'BOX'] } } })) uom[row.uom_code] = row.uom_id;

    plant = await fx.plant('P');
    const other = await fx.plant('Q');
    const warehouse = await fx.warehouse(plant, 'P-MAT', 'MATERIAL');
    const create = async (key: string, type: string, baseUomId = fx.ids.uom): Promise<void> => {
      item[key] = (await prisma.item.create({
        data: { item_code: code(key), item_name: `자재 ${key}`, item_type_code: type, base_uom_id: baseUomId, fifo_policy_code: 'FIFO' },
      })).item_id;
    };
    await create('RES', 'RAW_MATERIAL', uom.KG);
    // 재생재는 «신재 코드 + S» 다.
    await create('RESS', 'RAW_MATERIAL', uom.KG);
    await create('FLM', 'RAW_MATERIAL', uom.KG);
    await create('BX', 'MERCHANDISE');
    await create('Z0', 'RAW_MATERIAL');
    for (const key of ['SF', 'SFO', 'SF0']) await create(key, 'SEMI_FINISHED');
    await create('TOP', 'FINISHED');
    Object.assign(item, fx.items, { FG: fx.ids.fg });
    Object.assign(fx.items, item);

    // SF 는 0 줄도 있지만 다른 줄에서 펼쳐진다.
    await bom(plant, 'FG', 2, [['SF', 2], ['SF', 0], ['X', 4], ['RES', 500, uom.GR], ['FLM', 0.5, uom.GR], ['BX', 2, uom.BOX], ['Z0', 0], ['SFO', 2], ['SF0', 0]]);
    await bom(plant, 'SF', 1, [['X', 3], ['Y', 1], ['X', 0]]);
    await bom(plant, 'SF0', 1, [['V', 1]]);
    await bom(other, 'SFO', 1, [['W', 5]]);
    await bom(plant, 'TOP', 1, [['FG', 3], ['SF', 7, uom.BOX]]);

    const stock = (key: string, qty: number): Promise<bigint> => fx.stock(warehouse, key as ItemKey, qty);
    await stock('X', 23);
    await stock('Y', 100);
    await stock('RES', 1);
    await stock('RESS', 10);
    await stock('FLM', 1);
    await stock('SFO', 30);
    await stock('SF0', 5);
    second = await fx.warehouse(plant, 'P-MAT2', 'MATERIAL');
    await fx.stock(second, 'W', 9);
    await prisma.inventory_balance.updateMany({ where: { lot_id: await stock('V', 4) }, data: { on_hand_qty: 0 } });
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  async function bom(plantId: bigint, parent: string, baseQty: number, components: [string, number, bigint?][]): Promise<void> {
    const created = await prisma.bom.create({
      data: {
        parent_item_id: item[parent], plant_id: plantId, bom_code: code(`BOM-${parent}`), bom_version: 1, status_code: 'CONFIRMED', is_default: true,
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: baseQty, base_uom_id: fx.ids.uom,
      },
    });
    await prisma.bom_component.createMany({
      data: components.map(([key, qty, uomId], index) => ({
        bom_id: created.bom_id, component_item_id: item[key], required_qty: qty, uom_id: uomId ?? fx.ids.uom, sequence_no: index + 1,
      })),
    });
  }

  const get = (query: string): request.Test =>
    request(app.getHttpServer()).get(`/api/inventory/material-stocks?plantId=${plant}&${query}`).set('Cookie', fx.cookie);
  const list = async (query: string): Promise<Listing> => (await get(`finishedItemId=${item.FG}&${query}`).expect(200)).body as Listing;
  const codes = (listing: Listing): string[] => listing.items.map((row) => row.itemCode);
  const rowOf = (listing: Listing, key: string): Row => listing.items.find((row) => row.itemCode === code(key)) as Row;

  it('완제품을 맨 끝 자재까지 펼친다 — 반제품은 줄로 서지 않고 그 자재가 선다. 다른 공장에만 BOM 이 있는 구성품은 그대로 자재다', async () => {
    const listing = await list('productionQty=10&sort=itemCode');

    // SF 는 펼쳐져 X · Y 가 되고, SFO 의 BOM(다른 공장 · 자재 W)은 따라가지 않는다. 상품 BX 도 유형으로 거르지 않는다.
    expect(codes(listing)).toEqual(['BX', 'FLM', 'RES', 'SF0', 'SFO', 'X', 'Y', 'Z0'].map(code));
    expect(rowOf(listing, 'X')).toMatchObject({ unitRequiredQty: 5, requiredQty: 50, availableQty: 23, shortageQty: 27, producibleQty: 4, status: 'SHORT' });
    expect(rowOf(listing, 'Y')).toMatchObject({ unitRequiredQty: 1, requiredQty: 10, shortageQty: 0, producibleQty: 100, status: 'ENOUGH' });
    expect(rowOf(listing, 'SFO')).toMatchObject({ unitRequiredQty: 1, requiredQty: 10, producibleQty: 30, status: 'ENOUGH' });
    expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/material-stocks')(listing)).toBe(true);
  });

  it('BOM 단위가 재고 단위와 다르면 재고 단위로 바꾸고, 바꿀 수 없으면 필요량 칸을 비운다', async () => {
    const listing = await list('productionQty=10');

    expect(rowOf(listing, 'RES')).toMatchObject({ uomCode: 'KG', unitRequiredQty: 0.25, requiredQty: 2.5 });
    // 1대 소요량은 올리지 않고, 필요량(2.5 GR = 0.0025 KG)만 재고 단위 자릿수(KG 는 3자리)에서 올린다.
    expect(rowOf(listing, 'FLM')).toMatchObject({ unitRequiredQty: 0.00025, requiredQty: 0.003 });
    expect(rowOf(listing, 'BX')).toMatchObject({
      unitRequiredQty: null, requiredQty: null, regrindQty: null, shortageQty: null, producibleQty: null, status: 'NONE',
    });
  });

  it('재생재는 필요량의 90% 까지만 부족을 메우고, 생산 가능 대수는 신재 10% 에서 막힌다', async () => {
    // 신재 1 KG · 재생재 10 KG. 10대: 필요 2.5 → 재생재 인정 2.25(90%) → 부족 0. 100대: 필요 25 → 재생재 10 전부 → 부족 14.
    expect(rowOf(await list('productionQty=10'), 'RES')).toMatchObject({ availableQty: 1, regrindQty: 2.25, shortageQty: 0, status: 'ENOUGH' });
    expect(rowOf(await list('productionQty=100'), 'RES')).toMatchObject({ regrindQty: 10, shortageQty: 14, status: 'SHORT' });
    // 재고만 보면 (1 + 10) ÷ 0.25 = 44대지만 신재가 1대에 0.025 는 들어가야 해서 1 ÷ 0.025 = 40대다.
    expect(rowOf(await list('productionQty=10'), 'RES').producibleQty).toBe(40);
    expect(rowOf(await list('productionQty=10'), 'X').regrindQty).toBe(0);
  });

  it('소요량 0 인 줄의 자재는 재고와 관계없이 「필요 없음」이다 — 아래로 펼치지 않고, 다른 줄에서 쓰이면 보통 줄이다', async () => {
    const listing = await list('productionQty=10');

    // Z0 는 재고가 없고 SF0 는 5 있다. SF0 의 하위 자재 V 는 나오지 않는다. X 는 SF 의 BOM 에 0 줄도 있지만 다른 줄에서 쓰인다.
    // FG 의 BOM 에 0 줄이 있는 SF 는 다른 줄에서 펼쳐졌으므로 「필요 없음」 줄로도 서지 않는다.
    for (const key of ['Z0', 'SF0']) {
      expect(rowOf(listing, key)).toMatchObject({
        status: 'NOT_REQUIRED', unitRequiredQty: 0, requiredQty: 0, regrindQty: 0, shortageQty: 0, producibleQty: null,
      });
    }
    expect(rowOf(listing, 'SF0').availableQty).toBe(5);
    expect(listing.counts).toEqual({ all: 8, none: 1, short: 1, enough: 4, notRequired: 2, requestShort: 0, incoming: 0 });

    const only = await list('productionQty=10&status=NOT_REQUIRED');
    expect(codes(only)).toEqual(['SF0', 'Z0'].map(code));
    expect(only.counts).toEqual(listing.counts);
  });

  it('상태를 쉼표로 여럿 보내면 하나라도 맞는 자재를 싣고 건수는 그대로다 — 없는 상태가 섞이면 400 이다', async () => {
    const all = await list('productionQty=10&sort=itemCode');
    const stocked = await list('productionQty=10&sort=itemCode&status=SHORT,ENOUGH');

    expect(codes(stocked)).toEqual(['FLM', 'RES', 'SFO', 'X', 'Y'].map(code));
    expect(stocked.page.total).toBe(all.counts.short + all.counts.enough);
    expect(stocked.counts).toEqual(all.counts);
    await get(`finishedItemId=${item.FG}&status=SHORT,STOCKED`).expect(400);
  });

  it('전체 생산 가능 대수는 가장 적게 만들 수 있는 자재의 값이고, 검색 · 쪽으로 줄을 줄여도 그대로다', async () => {
    // X 4 · SFO 30 · RES 40 · Y 100 · FLM 4000 — 셀 수 없는 BX 와 필요 없는 Z0 · SF0 는 건너뛴다.
    expect((await list('productionQty=10')).producibleQty).toBe(4);
    const narrowed = await list(`productionQty=10&q=${code('Y')}&size=1`);
    expect(codes(narrowed)).toEqual([code('Y')]);
    expect(narrowed.producibleQty).toBe(4);
  });

  it('완제품 조건과 품목 유형이 함께 오면 둘 다 걸리고, 전체 생산 가능 대수는 유형으로 줄지 않는다', async () => {
    const narrowed = await list('productionQty=10&sort=itemCode&itemTypeCode=SEMI_FINISHED,MERCHANDISE');
    expect(codes(narrowed)).toEqual(['BX', 'SF0', 'SFO'].map(code));
    expect(narrowed.counts.all).toBe(3);
    // 걸러진 줄만 보면 SFO 의 30 이지만, 전체 대수는 걸러진 X 의 4 다.
    expect(narrowed.producibleQty).toBe(4);
  });

  it('기본 정렬은 급한 것부터다 — 재고 없음 · 부족 · 충분(만들 수 있는 대수가 적은 것 먼저) · 필요 없음', async () => {
    expect(codes(await list('productionQty=10'))).toEqual(['BX', 'X', 'SFO', 'RES', 'Y', 'FLM', 'SF0', 'Z0'].map(code));
    // 부족 수량으로 정렬하면 셀 수 없는 BX 가 맨 뒤다.
    const byShortage = codes(await list('productionQty=10&sort=shortageQty'));
    expect([byShortage[0], byShortage[7]]).toEqual([code('X'), code('BX')]);
  });

  it('생산 수량을 비우면 1대다', async () => {
    expect(rowOf(await list(''), 'X')).toMatchObject({ unitRequiredQty: 5, requiredQty: 5, shortageQty: 0 });
  });

  it('⛔ 이 공장에 기본 BOM 이 없는 품목은 400 이다 — 다른 공장에만 BOM 이 있어도 그렇다', async () => {
    for (const key of ['Y', 'SFO']) {
      const rejected = await get(`finishedItemId=${item[key]}`).expect(400);
      expect(rejected.body.errors.map((error: { field: string }) => error.field)).toEqual(['finishedItemId']);
    }
  });

  describe('자재를 쓰는 품목', () => {
    interface Usage { itemCode: string; itemId: number; unitRequiredQty: number | null; uomCode: string }
    const usedBy = async (key: string, plantId = plant): Promise<Usage[]> =>
      (await request(app.getHttpServer())
        .get(`/api/planning/boms:where-used?plantId=${plantId}&componentItemId=${item[key]}`).set('Cookie', fx.cookie).expect(200)).body.items as Usage[];
    const brief = (rows: Usage[]): [string, number | null][] => rows.map((row) => [row.itemCode, row.unitRequiredQty]);

    it('바로 위 반제품과 그 위 완제품까지 싣는다 — 1개에 드는 수량은 그 품목을 펼친 목록의 1대 소요량과 같다', async () => {
      const rows = await usedBy('X');

      // FG 는 직접 2 + SF 를 거쳐 3, TOP 은 FG 3개라 15. TOP 의 SF 줄(BOX)로는 올라가지 않는다.
      expect(brief(rows)).toEqual([[code('FG'), 5], [code('SF'), 3], [code('TOP'), 15]]);
      for (const row of rows) {
        const listing = (await get(`finishedItemId=${row.itemId}&q=${code('X')}`).expect(200)).body as Listing;
        expect(listing.items.map((stock) => stock.unitRequiredQty)).toEqual([row.unitRequiredQty]);
      }
      expect(contractValidator('production-02생산실행.json', 'GET /planning/boms:where-used')({ items: rows })).toBe(true);
    });

    it('소요량 0 인 줄 위로는 올라가지 않는다 — 자재가 0 으로 적힌 품목은 0 으로 싣는다', async () => {
      // V 는 SF0 에 들어가지만 FG 는 SF0 를 0 으로 적었다. Z0 는 FG 에 0 으로 적혀 있고 FG 는 TOP 에 들어간다.
      expect(brief(await usedBy('V'))).toEqual([[code('SF0'), 1]]);
      expect(brief(await usedBy('Z0'))).toEqual([[code('FG'), 0], [code('TOP'), 0]]);
    });

    it('수량은 자재의 재고 단위다 — 바꿀 수 없으면 null 이고, 다른 공장의 BOM 은 보지 않는다', async () => {
      expect(await usedBy('RES')).toMatchObject([{ itemCode: code('FG'), unitRequiredQty: 0.25, uomCode: 'KG' }, { itemCode: code('TOP'), unitRequiredQty: 0.75 }]);
      expect(brief(await usedBy('BX'))).toEqual([[code('FG'), null], [code('TOP'), null]]);
      // W 는 다른 공장에 있는 SFO 의 BOM 에만 들어간다.
      expect(await usedBy('W')).toEqual([]);
    });
  });

  describe('잔액 조회 — 완제품의 자재 · 재고 없는 줄', () => {
    interface Balance { itemCode: string; lotNo: string | null; unstocked?: boolean; [field: string]: unknown }
    interface Balances { items: Balance[]; page: { total: number }; summary: { itemCount: number } }
    const balances = (query: string): request.Test => request(app.getHttpServer()).get(`/api/inventory/balances?${query}`).set('Cookie', fx.cookie);
    const read = async (query: string): Promise<Balances> => (await balances(`plantId=${plant}&${query}`).expect(200)).body as Balances;
    const named = (rows: Balance[]): string[] => rows.map((row) => row.itemCode);
    const blank = (body: Balances): string[] => named(body.items.filter((row) => row.unstocked === true));
    const finished = (): string => `finishedItemId=${item.FG}`;

    it('완제품을 주면 그 자재의 재고만 싣는다 — 같은 공장에 재고가 있어도 그 완제품의 자재가 아니면 빠진다', async () => {
      const narrowed = await read(`groupBy=LOT&${finished()}`);

      // 재생재 RESS · 둘째 창고의 W 는 재고가 있지만 FG 의 자재가 아니다.
      expect(named((await read('groupBy=LOT')).items)).toEqual(expect.arrayContaining([code('RESS'), code('W')]));
      expect(named(narrowed.items)).toEqual(['FLM', 'RES', 'SF0', 'SFO', 'X', 'Y'].map(code));
      expect(narrowed).toMatchObject({ page: { total: 6 }, summary: { itemCount: 6 } });
    });

    it('재고 없는 자재를 수량 0 한 줄로 싣는다 — 자재별 재고 목록과 같은 품목이고, 재고가 있는 자재는 줄이 더 생기지 않는다', async () => {
      await prisma.item.update({ where: { item_id: item.Z0 }, data: { erp_spec: 'Z0 규격' } });
      const body = await read(`groupBy=LOT&${finished()}&includeUnstocked=true`);

      expect(named(body.items)).toEqual(codes(await list('sort=itemCode')));
      expect(blank(body)).toEqual([code('BX'), code('Z0')]);
      expect(body).toMatchObject({ page: { total: 8 }, summary: { itemCount: 8 } });
      expect(body.items.find((row) => row.itemCode === code('Z0'))).toMatchObject({
        onHandQty: 0, availableQty: 0, lotId: null, lotNo: null, warehouseId: null, locationId: null, inboundLotId: null, uomId: Number(fx.ids.uom),
        ownershipTypeCode: 'OWNED', ownerPartnerId: null,
        // 재고 없는 줄에도 규격은 싣는다 — LOT 이 없어 등록 시각은 비어 있다(client#2758).
        itemSpec: 'Z0 규격', lotCreatedAt: null,
      });
      expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/balances')(body)).toBe(true);
    });

    it('완제품 없이는 자재별 재고 목록과 같은 자재가 대상이다 — 창고를 주면 그 창고에 재고 줄이 없는 자재가 재고 없는 줄이다', async () => {
      const body = await read(`warehouseId=${second.warehouseId}&includeUnstocked=true`);
      const listing = (await get(`warehouseId=${second.warehouseId}&sort=itemCode`).expect(200)).body as Listing;

      expect(named(body.items)).toEqual(codes(listing));
      // 이 창고에는 W 만 있다. X 는 첫째 창고에 재고가 있어도 여기서는 재고 없는 줄이다.
      expect(named(body.items.filter((row) => row.unstocked !== true))).toEqual([code('W')]);
      expect(blank(body)).toContain(code('X'));
      // RESS 는 BOM 에 없고 첫째 창고에만 잔액 행이 있어, 이 창고의 대상이 아니다.
      expect(named(body.items)).not.toContain(code('RESS'));
    });

    it('잔액 행만 남고 수량이 0 인 자재도 재고 없는 줄이다 — includeZero 로 그 잔액 줄을 받으면 따로 만들지 않는다', async () => {
      const only = `itemId=${item.V}&groupBy=LOT&includeUnstocked=true`;

      expect((await read(only)).items).toMatchObject([{ itemCode: code('V'), unstocked: true, lotNo: null }]);
      const zero = (await read(`${only}&includeZero=true`)).items;
      expect(zero).toMatchObject([{ itemCode: code('V'), onHandQty: 0, lotNo: expect.any(String) }]);
      expect(zero[0].unstocked).toBeUndefined();
    });

    it('재고에 거는 조건이 오면 재고 없는 줄은 싣지 않는다 — 품목 조건과 검색어는 재고 없는 줄에도 걸린다', async () => {
      const scope = `${finished()}&includeUnstocked=true`;

      expect(blank(await read(`${scope}&qualityStatusCode=NORMAL`))).toEqual([]);
      expect(blank(await read(`${scope}&heldOnly=true`))).toEqual([]);
      expect(blank(await read(`${scope}&lotNo=NO-SUCH-LOT`))).toEqual([]);
      expect(named((await read(`${scope}&itemTypeCode=MERCHANDISE,SEMI_FINISHED`)).items)).toEqual(['BX', 'SF0', 'SFO'].map(code));
      // 검색어는 품목코드 · 품목명 · 규격을 대소문자 없이 본다. % 는 글자 그대로다.
      const searched = await read(`${scope}&q=${code('z0').toLowerCase()}`);
      expect(searched).toMatchObject({ items: [{ itemCode: code('Z0'), unstocked: true }], page: { total: 1 }, summary: { itemCount: 1 } });
      expect(named((await read(`q=${encodeURIComponent('자재 res')}`)).items)).toEqual([code('RES'), code('RESS')]);
      expect((await read(`${scope}&q=%25`)).items).toEqual([]);
    });

    it('⛔ 완제품 조건과 재고 없는 줄은 공장이 함께 와야 한다 — 그 공장에 기본 BOM 이 없는 품목도 400 이다', async () => {
      const fields = async (query: string): Promise<string[]> =>
        (await balances(query).expect(400)).body.errors.map((error: { field: string }) => error.field);

      expect(await fields(`warehouseId=${second.warehouseId}&${finished()}`)).toEqual(['plantId']);
      expect(await fields(`warehouseId=${second.warehouseId}&includeUnstocked=true`)).toEqual(['plantId']);
      expect(await fields(`plantId=${plant}&finishedItemId=${item.Y}`)).toEqual(['finishedItemId']);
    });
  });
});
