/**
 * 자재별 재고 목록(W-01-07 · 고객사 구매·자재팀 요청 2026-12-25 · 사용자 승인). 잔액 조회는 잔액 행이 없는 품목을 내지 않는다 —
 * 이 목록은 자재에서 출발해 재고가 한 번도 없던 자재도 0 으로 싣는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MST${randomUUID().slice(0, 6)}`;
const code = (key: string): string => `${PREFIX}-${key}`;

type Place = { warehouseId: bigint; locationId: bigint };
interface Row { itemCode: string; [field: string]: unknown }
interface Listing { items: Row[]; page: { total: number }; counts: Record<string, number>; producibleQty: number | null }

describe('자재별 재고 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plantA: bigint;
  let plantB: bigint;
  let mat: Place;
  let prod: Place;
  const item: Record<string, bigint> = {};
  const uom: Record<string, bigint> = {};
  let seq = 0;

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
    for (const row of await prisma.uom.findMany({ where: { uom_code: { in: ['KG'] } } })) uom[row.uom_code] = row.uom_id;

    plantA = await fx.plant('A');
    plantB = await fx.plant('B');
    mat = await fx.warehouse(plantA, 'A-MAT', 'MATERIAL');
    prod = await fx.warehouse(plantA, 'A-PROD', 'PRODUCTION');
    const matB = await fx.warehouse(plantB, 'B-MAT', 'MATERIAL');

    Object.assign(item, fx.items, { FG: fx.ids.fg });
    const create = async (key: string, type: string, baseUomId = fx.ids.uom, spec: string | null = null): Promise<void> => {
      item[key] = (await prisma.item.create({
        data: { item_code: code(key), item_name: `자재 ${key}`, item_type_code: type, base_uom_id: baseUomId, fifo_policy_code: 'FIFO', erp_spec: spec },
      })).item_id;
    };
    await create('KG', 'RAW_MATERIAL', uom.KG);
    await create('SF', 'SEMI_FINISHED', fx.ids.uom, 'SPEC-77 반제품');
    await create('MD', 'MERCHANDISE');
    await create('FGB', 'FINISHED');
    // A 공장 기본 BOM: X · Y · KG — W·SF 는 BOM 에 없다. B 공장 기본 BOM: Z.
    // 준비 도우미가 만든 BOM(구성품 X·Y·Z·W·V)은 A 공장의 기본이 아닌 옛 Rev 로 둔다.
    await prisma.bom.update({ where: { bom_id: fx.ids.bom }, data: { plant_id: plantA } });
    await bom(plantA, item.FG, ['X', 'Y', 'KG']);
    await bom(plantB, item.FGB, ['Z']);

    await stock('X', mat, 10);
    await stock('X', mat, 4, { held: true });
    await stock('X', mat, 2, { quality: 'DEFECTIVE' });
    await stock('X', prod, 7);
    await stock('X', prod, 3, { status: 'IN_TRANSIT' });
    await stock('W', prod, 0);
    await stock('SF', prod, 3, { status: 'IN_TRANSIT' });
    await stock('MD', mat, 5);
    await stock('FG', mat, 5);
    await stock('Z', matB, 9);
  }, 120_000);

  afterAll(async () => {
    await prisma.lot_hold.deleteMany({ where: { lot: { lot_no: { startsWith: PREFIX } } } });
    await fx.cleanup();
    await app.close();
  });

  async function bom(plantId: bigint, parentItemId: bigint, components: string[]): Promise<void> {
    const created = await prisma.bom.create({
      data: {
        parent_item_id: parentItemId, plant_id: plantId, bom_code: code(`BOM-${plantId}`), bom_version: 1, status_code: 'CONFIRMED', is_default: true,
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: fx.ids.uom,
      },
    });
    await prisma.bom_component.createMany({
      data: components.map((key, index) => ({
        bom_id: created.bom_id, component_item_id: item[key], required_qty: 1, uom_id: key === 'KG' ? uom.KG : fx.ids.uom, sequence_no: index + 1,
      })),
    });
  }

  async function stock(key: string, at: Place, qty: number, as: { held?: boolean; quality?: string; status?: string } = {}): Promise<void> {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    const lot = await prisma.lot.create({
      data: {
        lot_no: code(`ML${++seq}`), item_id: item[key], lot_type_code: 'MATERIAL', plant_id: warehouse.plant_id, initial_qty: qty || 1,
        uom_id: fx.ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
      },
    });
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: warehouse.plant_id, warehouse_id: at.warehouseId,
        location_id: at.locationId, item_id: item[key], lot_id: lot.lot_id, quality_status_code: as.quality ?? 'NORMAL',
        inventory_status_code: as.status ?? 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: fx.ids.uom,
      },
    });
    if (as.held) {
      await prisma.lot_hold.create({ data: { lot_id: lot.lot_id, held_by: fx.ids.user, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date() } });
    }
  }

  const list = async (query: string): Promise<Listing> =>
    (await request(app.getHttpServer()).get(`/api/inventory/material-stocks?${query}`).set('Cookie', fx.cookie).expect(200)).body as Listing;
  const codes = (listing: Listing): string[] => listing.items.map((row) => row.itemCode);
  const rowOf = (listing: Listing, key: string): Row => listing.items.find((row) => row.itemCode === code(key)) as Row;

  it('잔액 행이 한 번도 없던 BOM 자재를 수량 0 · 재고 없음으로 싣는다', async () => {
    const listing = await list(`plantId=${plantA}`);

    expect(rowOf(listing, 'Y')).toMatchObject({
      itemId: Number(item.Y), itemTypeCode: 'RAW_MATERIAL', uomId: Number(fx.ids.uom), onHandQty: 0, availableQty: 0, blockedQty: 0,
      inTransitQty: 0, lastTransactionAt: null, status: 'NONE', requiredQty: null, shortageQty: null, producibleQty: null,
    });
    expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/material-stocks')(listing)).toBe(true);
  });

  it('BOM 에 없어도 잔액 행이 있는 자재는 싣고, 자재가 아닌 유형과 다른 공장의 BOM · 재고는 뺀다', async () => {
    // W 는 잔액 0 인 행만 있고 SF 는 BOM 에 없는 반제품이다. MD(상품)·FG(완제품)는 재고가 있어도 빠진다.
    // Z 는 B 공장 것이고 V 는 기본이 아닌 BOM 에만 있어 빠진다.
    expect(codes(await list(`plantId=${plantA}`))).toEqual(['KG', 'SF', 'W', 'X', 'Y'].map(code));
    expect(codes(await list(`plantId=${plantB}`))).toEqual([code('Z')]);
  });

  it('수량은 같은 조건의 잔액 조회와 같다 — 불량 · LOT 보류는 가용에서 빠지고 이동 중은 보유에 넣지 않는다', async () => {
    const stockOf = rowOf(await list(`plantId=${plantA}`), 'X');
    const balances = (await request(app.getHttpServer())
      .get(`/api/inventory/balances?plantId=${plantA}&itemId=${item.X}&groupBy=ITEM`).set('Cookie', fx.cookie).expect(200)).body.items as Row[];

    expect(stockOf).toMatchObject({ onHandQty: 23, availableQty: 17, blockedQty: 6, inTransitQty: 3 });
    expect(balances).toHaveLength(1);
    for (const field of ['onHandQty', 'availableQty', 'reservedQty', 'pickedQty', 'blockedQty', 'inTransitQty']) {
      expect(stockOf[field]).toBe(balances[0][field]);
    }
  });

  it('창고를 주면 수량은 그 창고 것만이고, 그 창고에 잔액 행이 없는 BOM 밖 자재는 빠진다', async () => {
    expect(rowOf(await list(`plantId=${plantA}&warehouseId=${prod.warehouseId}`), 'X')).toMatchObject({ onHandQty: 7, availableQty: 7, inTransitQty: 3 });
    const material = await list(`plantId=${plantA}&warehouseId=${mat.warehouseId}`);
    expect(codes(material)).toEqual(['KG', 'X', 'Y'].map(code));
    expect(rowOf(material, 'X')).toMatchObject({ onHandQty: 16, availableQty: 10, blockedQty: 6, inTransitQty: 0 });
  });

  it('보유가 0 이어도 이동 중이 있으면 재고 없음이 아니다', async () => {
    expect(rowOf(await list(`plantId=${plantA}`), 'SF')).toMatchObject({ onHandQty: 0, inTransitQty: 3, status: 'ENOUGH' });
  });

  it('상태로 거르면 목록만 줄고 건수는 그대로다 — 검색은 건수까지 줄이고 규격으로도 찾는다', async () => {
    const none = await list(`plantId=${plantA}&status=NONE`);
    expect(codes(none)).toEqual(['KG', 'W', 'Y'].map(code));
    expect(none.page.total).toBe(3);
    expect(none.counts).toEqual({ all: 5, none: 3, short: 0, enough: 2 });

    const searched = await list(`plantId=${plantA}&q=spec-77`);
    expect(codes(searched)).toEqual([code('SF')]);
    expect(searched.counts).toEqual({ all: 1, none: 0, short: 0, enough: 1 });
  });
});
