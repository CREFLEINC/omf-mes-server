/**
 * PDA 피킹 중 포장 단위 조회(사용자 승인 2026-12-30).
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `PUN${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;

describe('피킹 단위 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let mat: Place;
  let other: Place;
  let pda: string;
  let bag: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    mat = await fx.warehouse(fx.ids.p1, 'MAT');
    other = await fx.warehouse(fx.ids.p1, 'OTHER');
    pda = await terminalToken('T1', mat.warehouseId);
    bag = Number((await prisma.uom.findFirstOrThrow({ where: { uom_code: 'BOX' } })).uom_id);
  });

  // 시험마다 품목의 포장 값을 비운다 — 앞 시험의 값이 남지 않는다.
  beforeEach(async () => {
    await prisma.item.updateMany({
      where: { item_id: { in: [fx.items.X, fx.items.Y] } },
      data: {
        cart_load_qty: null, pick_package_qty: null, pick_package_uom_id: null, default_package_count: null, default_package_uom_id: null,
        default_production_lot_size: null, default_lot_storage_uom_id: null,
      },
    });
  });

  afterAll(async () => {
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  it('대차 → LOT 에 적힌 소포장 → 품목 소포장 순서로 먼저 있는 단위를 준다 · 크기 1 인 소포장은 없는 것으로 본다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    const setItem = (data: object) => prisma.item.update({ where: { item_id: fx.items.X }, data });
    const unit = async () => (await read(lot)).body;
    expect(await unit()).toMatchObject({ unitCode: 'NONE', unitQty: null, itemPackageQty: null, lotPackageQty: null });

    await setItem({ pick_package_qty: 1, pick_package_uom_id: bag });
    expect(await unit()).toMatchObject({ unitCode: 'NONE', unitQty: null, packageUomId: null, itemPackageQty: 1 });
    // 관리웹에서 LOT 당 패키징 수량을 넣은 값이 바로 적은 크기보다 앞선다.
    await setItem({ default_production_lot_size: 100, default_lot_storage_uom_id: fx.ids.uom, default_package_count: 4, default_package_uom_id: bag });
    expect(await unit()).toMatchObject({ unitCode: 'PACKAGE', unitQty: 25, packageUomId: bag, packageUomCode: 'BOX', itemPackageQty: 25, itemPackageUomId: bag });
    await prisma.lot.update({ where: { lot_id: lot }, data: { package_uom_id: bag, package_count: 3, qty_per_package: 20 } });
    expect(await unit()).toMatchObject({ unitCode: 'PACKAGE', unitQty: 20, lotPackageQty: 20, itemPackageQty: 25 });
    await setItem({ cart_load_qty: 24 });
    expect(await unit()).toMatchObject({ unitCode: 'CART', unitQty: 24, packageUomId: null, itemPackageQty: 25, itemCartLoadQty: 24 });

    const last = await read(lot);
    expect(last.headers.etag).toBe(String((await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items.X } })).version_no));
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/pick-units');
    expect(validate(last.body) ? [] : validate.errors).toEqual([]);
  });

  it('바로 적은 소포장 크기로 피킹 때 나누고, 피킹 상세의 packageQty 에도 보인다', async () => {
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { pick_package_qty: 20, pick_package_uom_id: bag } });
    const picked = await pickItem('X', await fx.stock(mat, 'X', 50), 50);
    expect(picked.lines[0].pickedLots.map((row) => row.qty)).toEqual([20, 20, 10]);
    expect(picked.items[0]).toMatchObject({ packageQty: 20, packageUomCode: 'BOX', boxQty: null });
  });

  it('다른 창고 LOT · 만드는 품목의 LOT 은 400 이다', async () => {
    const [elsewhere, made] = [await fx.stock(other, 'X', 60), await fx.stock(mat, 'Y', 60)];
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_type_code: 'SEMI_FINISHED' } });
    try {
      expect((await get(await lotNo(elsewhere)).expect(400)).body.errors[0]).toMatchObject({ field: 'lotNo', message: '이 창고에 없는 LOT 입니다. 라벨을 다시 확인하세요.' });
      expect((await get(await lotNo(made)).expect(400)).body.errors[0]).toMatchObject({ field: 'lotNo', message: '포장 단위는 자재에만 쓸 수 있습니다.' });
    } finally {
      await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_type_code: 'RAW_MATERIAL' } });
    }
  });

  it('창고가 없는 PDA 와 관리웹 세션은 401 이다', async () => {
    const no = await lotNo(await fx.stock(mat, 'X', 60));
    await get(no, await terminalToken('T2', null)).expect(401);
    await request(app.getHttpServer()).get('/api/logistics/pick-units').query({ lotNo: no }).set('Cookie', fx.cookie).expect(401);
  });

  const get = (no: string, token = pda) => request(app.getHttpServer()).get('/api/logistics/pick-units').query({ lotNo: no }).set('Authorization', `Bearer ${token}`);
  const read = async (lotId: bigint) => get(await lotNo(lotId)).expect(200);
  const lotNo = async (lotId: bigint) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).lot_no;

  /** 품목 단위 지시서를 만들어 LOT 을 스캔해 집는다. */
  async function pickItem(item: ItemKey, lotId: bigint, qty: number): Promise<{ lines: { pickedLots: { qty: number }[] }[]; items: object[] }> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${lotId}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: mat.warehouseId, destination_location_id: other.locationId, released_at: new Date(),
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items[item], requested_qty: qty, uom_id: fx.ids.uom }] },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${lotId}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: mat.warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    });
    const res = await request(app.getHttpServer()).post(`/api/logistics/picking-orders/${order.picking_order_id}:pick-item`)
      .set('Authorization', `Bearer ${pda}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ lotNo: await lotNo(lotId), businessDate: '2026-12-30', occurredAt: new Date().toISOString() }).expect(200);
    return res.body;
  }

  async function terminalToken(code: string, warehouseId: bigint | null): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
