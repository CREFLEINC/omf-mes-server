/**
 * 품목의 생산 창고(사용자 결정 2026-12-26) — 공장 · 품목마다 하나를 한 번에 정하고, W/O 배포가 재고보다 먼저 따른다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { applyProductionWarehouseFill, planProductionWarehouseFill } from '../src/mdm/item/item-production-warehouse-fill';
import { PrismaService } from '../src/prisma/prisma.service';
import { ITEMS, ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `IPW${randomUUID().slice(0, 6)}`;

describe('품목의 생산 창고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let p1: bigint;
  let p2: bigint;
  const w: Record<string, Place> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    p1 = fx.ids.p1 = await fx.plant('P1');
    p2 = fx.ids.p2 = await fx.plant('P2');
    for (const key of ['A', 'B']) w[key] = await fx.warehouse(p1, key, 'PRODUCTION');
    w.MAT = await fx.warehouse(p1, 'MAT', 'MATERIAL');
    w.OTHER = await fx.warehouse(p2, 'OTHER', 'PRODUCTION');
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-06-05', 'W-06-07'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    await prisma.item.update({ where: { item_id: fx.items.V }, data: { item_type_code: 'SEMI_FINISHED' } });
  });

  beforeEach(() => prisma.item_production_warehouse.deleteMany({ where: { plant_id: { in: [p1, p2] } } }));

  afterAll(async () => {
    await prisma.item_production_warehouse.deleteMany({ where: { plant_id: { in: [p1, p2] } } });
    await fx.cleanup();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const post = (body: object, cookie = fx.cookie) =>
    http().post('/api/mdm/item-production-warehouses:assign').set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send(body);
  const assign = (at: Place | null, items: ItemKey[], plantId = p1) =>
    post({ plantId: Number(plantId), warehouseId: at === null ? null : Number(at.warehouseId), itemIds: items.map((key) => Number(fx.items[key])) });
  /** 저장된 것 — `공장:품목:창고`. */
  async function saved(): Promise<string[]> {
    const rows = await prisma.item_production_warehouse.findMany({ where: { plant_id: { in: [p1, p2] } } });
    const at = (id: bigint) => Object.keys(w).find((key) => w[key].warehouseId === id);
    return rows.map((row) => `${row.plant_id === p1 ? 'P1' : 'P2'}:${ITEMS.find((key) => fx.items[key] === row.item_id)}:${at(row.warehouse_id)}`).sort();
  }

  it('여러 품목을 한 번에 정하고, 바꾸고, 푼다 — 바뀐 품목만 센다 · 다른 공장 것은 그대로다', async () => {
    const first = await assign(w.A, ['Y', 'X']).expect(200);
    const validate = contractValidator('mdm-기준정보.json', 'POST /mdm/item-production-warehouses:assign');
    expect(validate(first.body) ? [] : validate.errors).toEqual([]);
    expect(first.body).toEqual({ plantId: Number(p1), warehouseId: Number(w.A.warehouseId), changedCount: 2 });
    await assign(w.OTHER, ['X'], p2).expect(200);

    expect((await assign(w.B, ['X', 'Z']).expect(200)).body.changedCount).toBe(2);
    expect((await assign(w.B, ['X', 'Z']).expect(200)).body.changedCount).toBe(0);
    expect(await saved()).toEqual(['P1:X:B', 'P1:Y:A', 'P1:Z:B', 'P2:X:OTHER']);

    expect((await assign(null, ['X', 'W']).expect(200)).body.changedCount).toBe(1);
    expect(await saved()).toEqual(['P1:Y:A', 'P1:Z:B', 'P2:X:OTHER']);
  });

  it('한 품목이라도 잘못되면 아무것도 저장하지 않는다 — 없는 품목 · 반제품', async () => {
    const res = await post({ plantId: Number(p1), warehouseId: Number(w.A.warehouseId), itemIds: [Number(fx.items.X), 999999999, Number(fx.items.V)] }).expect(400);
    expect(res.body.errors.map((e: { field: string; code: string }) => [e.field, e.code])).toEqual([['itemIds[1]', 'INVALID'], ['itemIds[2]', 'INVALID']]);
    expect(await saved()).toEqual([]);
  });

  it('그 공장의 사용 중인 생산창고만 고른다 — 자재 창고 · 다른 공장 · 사용 중지는 거절', async () => {
    const stopped = await fx.warehouse(p1, 'STOP', 'PRODUCTION');
    await prisma.warehouse.update({ where: { warehouse_id: stopped.warehouseId }, data: { is_active: false } });
    for (const at of [w.MAT, w.OTHER, stopped]) {
      const res = await assign(at, ['X']).expect(400);
      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'warehouseId', code: 'INVALID' })]);
    }
    expect(await saved()).toEqual([]);
  });

  it('품목 목록 · 상세에 공장마다 정한 창고가 실리고, 창고로 · 미지정으로 거른다 — 미지정에는 반제품 · 제품이 없다', async () => {
    await assign(w.A, ['X']).expect(200);
    await assign(w.OTHER, ['X', 'Y'], p2).expect(200);
    const list = async (query: object) => {
      const res = await http().get('/api/mdm/items').query({ q: PREFIX, size: 50, ...query }).set('Cookie', fx.cookie).expect(200);
      const validate = contractValidator('mdm-기준정보.json', 'GET /mdm/items');
      expect(validate(res.body) ? [] : validate.errors).toEqual([]);
      return (res.body.items as { itemCode: string; productionWarehouses: { plantId: number; warehouseId: number; warehouseCode: string }[] }[]);
    };
    const codes = async (query: object) => (await list(query)).map((row) => row.itemCode.replace(`${PREFIX}-`, ''));

    expect((await list({})).find((row) => row.itemCode === `${PREFIX}-X`)?.productionWarehouses).toEqual([
      expect.objectContaining({ plantId: Number(p1), warehouseId: Number(w.A.warehouseId), warehouseCode: `${PREFIX}-A` }),
      expect.objectContaining({ plantId: Number(p2), warehouseId: Number(w.OTHER.warehouseId), warehouseCode: `${PREFIX}-OTHER` }),
    ]);
    expect(await codes({ productionWarehouseId: Number(w.OTHER.warehouseId) })).toEqual(['X', 'Y']);
    expect(await codes({ productionWarehouseUnassigned: true, plantId: Number(p1) })).toEqual(['W', 'Y', 'Z']);
    expect(await codes({ productionWarehouseUnassigned: true, plantId: Number(p1), itemTypeCode: 'SEMI_FINISHED' })).toEqual([]);
    const refused = await http().get('/api/mdm/items').query({ productionWarehouseUnassigned: true }).set('Cookie', fx.cookie).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'plantId', code: 'REQUIRED' })]);

    const detail = await http().get(`/api/mdm/items/${fx.items.Y}`).set('Cookie', fx.cookie).expect(200);
    expect(detail.body.item.productionWarehouses).toEqual([expect.objectContaining({ plantId: Number(p2), warehouseCode: `${PREFIX}-OTHER` })]);
  });

  it('처음 채우기 — 그 공장 확정 BOM 의 자재 가운데 비어 있는 것만 단위로 갈라 정한다', async () => {
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.ids.uom } } });
    const base = await prisma.uom.findUniqueOrThrow({ where: { uom_id: fx.ids.uom } });
    const bom = (plantId: bigint, version: number, status: string, keys: ItemKey[]) => prisma.bom.create({ data: {
      parent_item_id: fx.ids.fg, bom_code: `${PREFIX}-F`, bom_version: version, status_code: status, plant_id: plantId,
      effective_from: new Date('2026-01-01T00:00:00Z'), base_qty: 1, base_uom_id: fx.ids.uom,
      bom_component: { create: keys.map((key, index) => ({ component_item_id: fx.items[key], required_qty: 1, uom_id: fx.ids.uom, sequence_no: index + 1 })) },
    } });
    const made = [await bom(p1, 1, 'CONFIRMED', ['X', 'Y', 'V']), await bom(p1, 2, 'CONFIRMED', ['Y', 'Z']), await bom(p1, 3, 'OBSOLETE', ['W']), await bom(p2, 4, 'CONFIRMED', ['W'])];
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { base_uom_id: other.uom_id } });
    try {
      await assign(w.B, ['X']).expect(200);
      const input = { plantCode: `${PREFIX}-P1`, uomCode: base.uom_code, matchedWarehouseCode: `${PREFIX}-A`, otherWarehouseCode: `${PREFIX}-B` };
      const plan = await planProductionWarehouseFill(prisma, input);
      expect([plan.alreadyAssigned, ...plan.groups.map((group) => group.items.map((item) => item.itemCode))]).toEqual([1, [`${PREFIX}-Z`], [`${PREFIX}-Y`]]);
      expect(await saved()).toEqual(['P1:X:B']);

      expect(await applyProductionWarehouseFill(prisma, plan)).toBe(2);
      expect(await saved()).toEqual(['P1:X:B', 'P1:Y:B', 'P1:Z:A']);
      expect(await applyProductionWarehouseFill(prisma, plan)).toBe(0);
      await expect(planProductionWarehouseFill(prisma, { ...input, otherWarehouseCode: `${PREFIX}-MAT` })).rejects.toThrow('생산창고가 아닙니다');
    } finally {
      const ids = made.map((row) => row.bom_id);
      await prisma.bom_component.deleteMany({ where: { bom_id: { in: ids } } });
      await prisma.bom.deleteMany({ where: { bom_id: { in: ids } } });
      await prisma.item.update({ where: { item_id: fx.items.Y }, data: { base_uom_id: fx.ids.uom } });
    }
  });

  it('창고가 생산창고가 아니게 되면 그 창고로 정한 품목은 미지정으로 돌아간다', async () => {
    const turning = await fx.warehouse(p1, 'TURN', 'PRODUCTION');
    await assign(turning, ['X']).expect(200);
    await assign(w.A, ['Y']).expect(200);
    const change = async (warehouseTypeCode: string) => {
      const row = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: turning.warehouseId } });
      await http().put(`/api/mdm/warehouses/${turning.warehouseId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(row.version_no))
        .send({ businessUnitId: Number(row.business_unit_id), warehouseCode: row.warehouse_code, warehouseName: '이름만 바꿈', warehouseTypeCode, isExternal: false, isDefect: false })
        .expect(200);
      return saved();
    };

    expect(await change('PRODUCTION')).toEqual(['P1:X:undefined', 'P1:Y:A']);
    expect(await change('GENERAL')).toEqual(['P1:Y:A']);
  });
});
