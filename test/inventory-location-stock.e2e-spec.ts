/**
 * 위치별 재고 목록 — 창고 POP 재고 조회(P-06-02 · 사용자 승인 2026-12-26).
 *
 * 창고 A 의 위치(코드 끝):
 *   01(구역 없음) · Z3(하위가 모두 사용 중지라 맨 아래) · Z1 › D(랙 단계지만 맨 아래) · Z1 › R1 › L01 · L02 · L10 · Z2 › R1 › L01 · L02(사용 중지) · L03(삭제)
 * 재고: L01 = X·Y 정상 · L02 = X 불량 · L10 = 이동 중만 · Z2 의 L01 = 이동 중 + 도착분 · Z2 의 L02 = 사용 중지한 위치의 재고
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey, MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `LST${randomUUID().slice(0, 6).toUpperCase()}`;

interface Place { locationId: number; locationCode: string }
interface Row { location: Place; zone: Place | null; rack: Place | null; level: string | null; stock: { itemCode: string } | null }
interface Listing { items: Row[]; page: { total: number }; summary: { locationCount: number } }

describe('위치별 재고 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let [warehouse, otherWarehouse, foreignWarehouse] = [0n, 0n, 0n];
  const at: Record<string, bigint> = {};
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    const plant = await fx.plant('P');
    const main = await fx.warehouse(plant, 'A', 'MATERIAL');
    warehouse = main.warehouseId;
    at['01'] = main.locationId;
    otherWarehouse = (await fx.warehouse(plant, 'B', 'MATERIAL')).warehouseId;
    foreignWarehouse = (await fx.warehouse(await fx.plant('Q'), 'C', 'MATERIAL')).warehouseId;

    const add = async (key: string, level: string, parent: string | null, extra: { alias_name?: string; is_active?: boolean; is_deleted?: boolean } = {}): Promise<void> => {
      at[key] = (await prisma.location.create({
        data: {
          warehouse_id: warehouse, location_code: `${PREFIX}-A-${key}`, location_name: `${PREFIX}-A-${key}`, location_level_code: level,
          parent_location_id: parent === null ? null : at[parent], ...extra,
        },
      })).location_id;
    };
    // 창고를 만들면 DB 가 넣는 적치 대기 · 창고 전체 자리는 이 시험이 셀 위치가 아니다.
    await prisma.location.deleteMany({ where: { warehouse_id: warehouse, NOT: { system_role_code: null } } });
    // 코드 순서와 다르게 만들어 정렬이 만든 순서에 기대지 않게 한다.
    const places: Parameters<typeof add>[] = [
      ['Z2', 'ZONE', null], ['Z2-R1', 'RACK', 'Z2'], ['Z2-R1-L01', 'LEVEL', 'Z2-R1'],
      ['Z2-R1-L02', 'LEVEL', 'Z2-R1', { is_active: false }], ['Z2-R1-L03', 'LEVEL', 'Z2-R1', { is_deleted: true }],
      ['Z3', 'ZONE', null], ['Z3-R1', 'RACK', 'Z3', { is_active: false }],
      ['Z1', 'ZONE', null], ['Z1-R1', 'RACK', 'Z1'], ['Z1-R1-L10', 'LEVEL', 'Z1-R1'],
      ['Z1-R1-L02', 'LEVEL', 'Z1-R1', { alias_name: 'Kệ Đỏ 2' }], ['Z1-R1-L01', 'LEVEL', 'Z1-R1'], ['Z1-D', 'RACK', 'Z1', { alias_name: `${PREFIX}-A-Z3 옆` }],
    ];
    for (const place of places) await add(...place);
    const stock = async (key: string, item: ItemKey, qty: number, state: { quality_status_code?: string; inventory_status_code?: string } = {}): Promise<bigint> => {
      const lot = await fx.stock({ warehouseId: warehouse, locationId: at[key] }, item, qty);
      await prisma.inventory_balance.updateMany({ where: { lot_id: lot }, data: state });
      if (state.quality_status_code !== undefined) await prisma.lot.update({ where: { lot_id: lot }, data: { status_code: state.quality_status_code } });
      return lot;
    };
    await stock('Z1-R1-L01', 'Y', 7);
    await stock('Z1-R1-L01', 'X', 5);
    await stock('Z1-R1-L02', 'X', 3, { quality_status_code: 'DEFECTIVE' });
    await stock('Z1-R1-L10', 'X', 9, { inventory_status_code: 'IN_TRANSIT' });
    await stock('Z2-R1-L02', 'X', 1);
    const partly = await stock('Z2-R1-L01', 'Z', 40);
    const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: partly } });
    const { inventory_balance_id: _id, available_qty: _available, ...same } = row;
    await prisma.inventory_balance.create({ data: { ...same, inventory_status_code: 'IN_TRANSIT', on_hand_qty: 60 } });

    const terminal = async (key: string, type: string, warehouseId: bigint | null): Promise<void> => {
      const created = await prisma.terminal.create({
        data: { terminal_code: `${PREFIX}-${key}`, plant_id: plant, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
      });
      tokens[key] = app.get(JwtService).sign({
        sub: Number(created.terminal_id), typ: 'terminal', tv: created.token_version, terminalCode: created.terminal_code, plantId: Number(plant),
      });
    };
    const terminals: Parameters<typeof terminal>[] = [['POP', 'POP', otherWarehouse], ['LINE', 'POP', null], ['PDA', 'MOBILE', warehouse]];
    for (const each of terminals) await terminal(...each);
  }, 120_000);

  afterAll(async () => {
    await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: PREFIX } } });
    await fx.cleanup();
    await app.close();
  });

  const get = (query: Record<string, unknown>, token = 'POP'): request.Test =>
    request(app.getHttpServer()).get('/api/inventory/location-stocks').query({ warehouseId: Number(warehouse), ...query })
      .set('Authorization', `Bearer ${tokens[token]}`);
  const list = async (query: Record<string, unknown> = {}): Promise<Listing> => (await get(query).expect(200)).body as Listing;
  const short = (place: Place | null): string | undefined => place?.locationCode.slice(`${PREFIX}-A-`.length);
  const shown = (listing: Listing): string[] =>
    listing.items.map(({ location, stock }) => `${short(location)}${stock === null ? '' : ` ${stock.itemCode.slice(PREFIX.length + 1)}`}`);

  const ALL = ['01', 'Z3', 'Z1-D', 'Z1-R1-L01 X', 'Z1-R1-L01 Y', 'Z1-R1-L02 X', 'Z1-R1-L10', 'Z2-R1-L01 Z'];

  it('위치 순서대로 재고를 잇고 빈 위치도 한 줄로 싣는다 — 사용 중지 · 삭제 · 하위가 있는 위치와 도착 전 재고는 없다', async () => {
    const listing = await list();
    const matches = contractValidator('logistics-01자재창고.json', 'GET /inventory/location-stocks');
    expect(matches(listing) || matches.errors).toBe(true);
    expect(shown(listing)).toEqual(ALL);
    expect(listing.summary).toEqual({ locationCount: 7, lotCount: 4 });
    expect(listing.items.map(({ zone, rack, level }) => [short(zone), short(rack), level].join('/'))).toEqual(
      ['//', '//', 'Z1//', 'Z1/Z1-R1/1', 'Z1/Z1-R1/1', 'Z1/Z1-R1/2', 'Z1/Z1-R1/10', 'Z2/Z2-R1/1'],
    );
    expect(listing.items.at(-1)?.stock).toMatchObject({ onHandQty: 40, inTransitQty: 60 });
  });

  it('쪽을 이으면 전체와 같고 건수는 쪽이 아니라 전체다', async () => {
    const pages = await Promise.all([1, 2, 3].map((page) => list({ page, size: 3 })));
    expect(pages.flatMap(shown)).toEqual(ALL);
    expect(pages.map(({ page, summary }) => [page.total, summary.locationCount])).toEqual(Array(3).fill([8, 7]));
  });

  it('품질로 좁혀도 다른 품질의 재고가 있는 위치는 빈 위치가 아니다', async () => {
    expect(shown(await list({ stock: 'EMPTY' }))).toEqual(['01', 'Z3', 'Z1-D', 'Z1-R1-L10']);
    expect(shown(await list({ stock: 'EMPTY', qualityStatusCode: 'DEFECTIVE' }))).toEqual(['01', 'Z3', 'Z1-D', 'Z1-R1-L10']);
    expect(shown(await list({ qualityStatusCode: 'DEFECTIVE' }))).toEqual(['01', 'Z3', 'Z1-D', 'Z1-R1-L02 X', 'Z1-R1-L10']);
    expect(shown(await list({ stock: 'STOCKED', qualityStatusCode: 'DEFECTIVE' }))).toEqual(['Z1-R1-L02 X']);
  });

  it('구역 · 랙 · 구역 없음으로 좁힌다', async () => {
    expect(shown(await list({ scopeLocationId: Number(at.Z1) }))).toEqual(ALL.filter((row) => row.startsWith('Z1')));
    expect(shown(await list({ scopeLocationId: Number(at['Z2-R1']) }))).toEqual(['Z2-R1-L01 Z']);
    expect(shown(await list({ unzoned: true }))).toEqual(['01', 'Z3']);
  });

  it('코드가 정확히 같으면 그 위치만, 아니면 성조 · 공백을 가리지 않고 낱말이 모두 든 위치다', async () => {
    expect(shown(await list({ q: `${PREFIX}-a-z3` }))).toEqual(['Z3']);
    expect(shown(await list({ q: '2 ke do' }))).toEqual(['Z1-R1-L02 X']);
    expect(shown(await list({ q: 'r1-l01' }))).toEqual(['Z1-R1-L01 X', 'Z1-R1-L01 Y', 'Z2-R1-L01 Z']);
  });

  it('구역 · 랙 목록의 위치 수는 그 범위로 부른 목록의 위치 수와 같다', async () => {
    const zones = async (query: Record<string, unknown> = {}): Promise<request.Response> => request(app.getHttpServer())
      .get('/api/inventory/location-stock-zones').query({ warehouseId: Number(warehouse), ...query }).set('Authorization', `Bearer ${tokens.POP}`).expect(200);
    const { body } = await zones();
    const matches = contractValidator('logistics-01자재창고.json', 'GET /inventory/location-stock-zones');
    expect(matches(body) || matches.errors).toBe(true);
    expect([body.locationCount, body.unzonedCount]).toEqual([7, 2]);
    const counted = (items: { zone: Place; locationCount: number; racks: { rack: Place; locationCount: number }[] }[]): [Place, number][] =>
      items.flatMap(({ zone, locationCount, racks }) => [[zone, locationCount], ...racks.map((each): [Place, number] => [each.rack, each.locationCount])] as [Place, number][]);
    expect(counted(body.items).map(([place, count]) => [short(place), count])).toEqual([['Z1', 4], ['Z1-R1', 3], ['Z2', 1], ['Z2-R1', 1]]);
    for (const [place, count] of counted(body.items)) {
      expect((await list({ scopeLocationId: place.locationId })).summary.locationCount).toBe(count);
    }
    expect(counted((await zones({ q: 'ke do' })).body.items).map(([place, count]) => [short(place), count])).toEqual([['Z1', 1], ['Z1-R1', 1]]);
    await request(app.getHttpServer()).get(`/api/inventory/location-stock-zones?warehouseId=${foreignWarehouse}`)
      .set('Authorization', `Bearer ${tokens.POP}`).expect(401);
  });

  it('다른 창고의 위치나 구역 없음과 함께 보낸 범위는 400 이다', async () => {
    const other = await prisma.location.findFirstOrThrow({ where: { warehouse_id: otherWarehouse } });
    for (const query of [{ scopeLocationId: Number(other.location_id) }, { scopeLocationId: Number(at.Z1), unzoned: true }]) {
      expect((await get(query).expect(400)).body.errors[0].field).toBe('scopeLocationId');
    }
  });

  it('재고 잔액의 상위 위치 범위 — 하위 위치의 재고가 모두 나오고 옆 구역 것은 없다. 다른 공장 위치는 401 이다', async () => {
    const balances = (query: Record<string, unknown>): request.Test =>
      request(app.getHttpServer()).get('/api/inventory/balances').query({ groupBy: 'LOCATION', size: 200, ...query }).set('Authorization', `Bearer ${tokens.POP}`);
    const under = async (key: string): Promise<string[]> => {
      const { body } = await balances({ scopeLocationId: Number(at[key]) }).expect(200);
      const items = body.items as { locationCode: string; itemCode: string }[];
      expect(body.page.total).toBe(items.length);
      return items.map((row) => `${row.locationCode.slice(`${PREFIX}-A-`.length)} ${row.itemCode.slice(PREFIX.length + 1)}`).sort();
    };
    expect(await under('Z1')).toEqual(['Z1-R1-L01 X', 'Z1-R1-L01 Y', 'Z1-R1-L02 X', 'Z1-R1-L10 X']);
    expect(await under('Z2-R1')).toEqual(['Z2-R1-L01 Z', 'Z2-R1-L02 X']);
    expect(await under('Z1-R1-L02')).toEqual(['Z1-R1-L02 X']);
    expect(await under('Z1-D')).toEqual([]);
    const foreign = await prisma.location.findFirstOrThrow({ where: { warehouse_id: foreignWarehouse } });
    await balances({ scopeLocationId: Number(foreign.location_id) }).expect(401);
  });

  it('재고가 있는 위치 — 도착한 것과 이동 중인 것을 나눠 준다', async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-06-07' } });
    const { body } = await request(app.getHttpServer()).get(`/api/inventory/stocked-locations?warehouseId=${warehouse}`).set('Cookie', fx.cookie).expect(200);
    const matches = contractValidator('logistics-01자재창고.json', 'GET /inventory/stocked-locations');
    expect(matches(body) || matches.errors).toBe(true);
    const places = (...keys: string[]): number[] => keys.map((key) => Number(at[key])).sort((a, b) => a - b);
    expect(body).toEqual({
      locationIds: places('Z1-R1-L01', 'Z1-R1-L02', 'Z2-R1-L01', 'Z2-R1-L02'),
      inTransitLocationIds: places('Z1-R1-L10', 'Z2-R1-L01'),
    });
    const empty = await request(app.getHttpServer()).get(`/api/inventory/stocked-locations?warehouseId=${otherWarehouse}`).set('Cookie', fx.cookie).expect(200);
    expect(empty.body).toEqual({ locationIds: [], inTransitLocationIds: [] });
  });

  it('창고 POP 만 자기 공장의 창고를 읽는다', async () => {
    await get({ warehouseId: Number(otherWarehouse) }).expect(200);
    await get({ warehouseId: Number(foreignWarehouse) }).expect(401);
    await get({}, 'LINE').expect(401);
    await get({}, 'PDA').expect(401);
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'P-06-02' } });
    await request(app.getHttpServer()).get(`/api/inventory/location-stocks?warehouseId=${warehouse}`).set('Cookie', fx.cookie).expect(403);
  });
});
