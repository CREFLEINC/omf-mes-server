/**
 * PDA 피킹 중 포장 단위 조회 · 등록(사용자 승인 2026-12-30) — 품목 기본값에 적고, 소포장이면 스캔한 LOT 에도 적용한다.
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
const REGISTER = '/api/logistics/pick-units:register';

describe('피킹 단위 조회 · 등록 (e2e)', () => {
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

  // 시험마다 품목의 포장 값을 비운다 — 앞 시험의 등록이 남지 않는다.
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

  it('등록된 단위가 없으면 NONE 이고, 소포장을 등록하면 품목과 LOT 에 적혀 다음 피킹이 그 크기로 나눈다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    expect((await read(lot)).body).toMatchObject({ unitCode: 'NONE', unitQty: null, itemPackageQty: null, lotPackageQty: null });

    const saved = await register(lot, { unitCode: 'PACKAGE', qty: 20, packageUomId: bag });
    expect(saved.body).toMatchObject({
      unitCode: 'PACKAGE', unitQty: 20, packageUomId: bag, packageUomCode: 'BOX', lotPackageQty: 20, itemPackageQty: 20, itemPackageUomId: bag, itemCartLoadQty: null,
    });
    const again = await read(lot);
    expect([again.body, again.headers.etag]).toEqual([saved.body, saved.headers.etag]);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/pick-units');
    expect(validate(again.body) ? [] : validate.errors).toEqual([]);
    expect(await lotOf(lot)).toEqual([3, 20]);

    // 값이 없던 다른 LOT 도 품목 값으로 나뉜다.
    const next = await fx.stock(mat, 'X', 50);
    const picked = await pickItem('X', next, 50);
    expect(picked.lines[0].pickedLots.map((row) => row.qty)).toEqual([20, 20, 10]);
    expect(picked.items[0]).toMatchObject({ packageQty: 20, packageUomCode: 'BOX', boxQty: null });
  });

  it('LOT 기본 크기는 그대로 두고, 나누어떨어지면 LOT 당 패키징 수량에 · 아니면 바로 적는 칸에 적는다', async () => {
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { default_production_lot_size: 100, default_lot_storage_uom_id: fx.ids.uom } });
    const lot = await fx.stock(mat, 'X', 100);

    await register(lot, { unitCode: 'PACKAGE', qty: 25, packageUomId: bag });
    expect(await itemOf()).toEqual({ lotSize: 100, count: 4, uom: bag, direct: null, directUom: null });
    expect(await lotOf(lot)).toEqual([4, 25]);

    // 100 은 30 으로 나누어떨어지지 않는다 — LOT 의 옛 크기를 비워 품목 값을 쓰게 한다.
    const changed = await register(lot, { unitCode: 'PACKAGE', qty: 30, packageUomId: bag });
    expect(changed.body).toMatchObject({ unitCode: 'PACKAGE', unitQty: 30, lotPackageQty: null, itemPackageQty: 30 });
    expect(await itemOf()).toEqual({ lotSize: 100, count: null, uom: null, direct: 30, directUom: bag });
    expect(await lotOf(lot)).toEqual([null, null]);

    await register(lot, { unitCode: 'PACKAGE', qty: 50, packageUomId: bag });
    expect(await itemOf()).toEqual({ lotSize: 100, count: 2, uom: bag, direct: null, directUom: null });
  });

  it('관리웹이 못 받는 패키징 수량은 바로 적는 칸에 적는다 — LOT 기본 크기 1 을 0.05 로 나누면 20 이라 저장이 막힌다', async () => {
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { default_production_lot_size: 1, default_lot_storage_uom_id: fx.ids.uom } });
    const lot = await fx.stock(mat, 'X', 10);

    await register(lot, { unitCode: 'PACKAGE', qty: 0.05, packageUomId: bag });

    expect(await itemOf()).toMatchObject({ count: null, direct: 0.05 });
  });

  it('대차 적재 수량은 품목에만 적고 소포장보다 먼저 쓴다 · 크기 1 인 소포장은 없는 것으로 본다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    await register(lot, { unitCode: 'PACKAGE', qty: 1, packageUomId: bag });
    expect((await read(lot)).body).toMatchObject({ unitCode: 'NONE', unitQty: null, packageUomId: null, itemPackageQty: 1 });

    const before = await lotOf(lot);
    const cart = await register(lot, { unitCode: 'CART', qty: 24 });
    expect(cart.body).toMatchObject({ unitCode: 'CART', unitQty: 24, packageUomId: null, itemCartLoadQty: 24 });
    expect(await lotOf(lot)).toEqual(before);

    expect((await register(lot, { unitCode: 'PACKAGE', qty: 20, packageUomId: bag })).body).toMatchObject({ unitCode: 'CART', unitQty: 24, itemPackageQty: 20 });
  });

  it('누가 어떤 값에서 어떤 값으로 바꿨는지 품목과 LOT 에 남기고, 같은 키로 다시 보내면 한 번만 바꾼다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    await register(lot, { unitCode: 'PACKAGE', qty: 20, packageUomId: bag });
    const etag = (await read(lot)).headers.etag;
    const key = randomUUID();
    const body = { lotId: Number(lot), unitCode: 'PACKAGE', qty: 30, packageUomId: bag };

    const first = await send(body, etag, key).expect(200);
    const replay = await send(body, etag, key).expect(200);

    expect([replay.body, replay.headers.etag]).toEqual([first.body, String(Number(etag) + 1)]);
    const audits = await prisma.audit_event.findMany({ where: { correlation_id: key, event_type_code: 'PICK_UNIT_REGISTER' }, orderBy: { target_type_code: 'asc' } });
    expect(audits.map((row) => [row.target_type_code, row.target_id, row.before_value, row.after_value])).toEqual([
      ['ITEM', fx.items.X, expect.objectContaining({ packageQty: 20 }), expect.objectContaining({ packageQty: 30, workerNo: WORKER_NO })],
      ['LOT', lot, { packageQty: 20 }, expect.objectContaining({ packageQty: 30, workerNo: WORKER_NO })],
    ]);
  });

  it('화면을 연 뒤 품목이 바뀌었으면 409 이고 LOT 도 바꾸지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    const { etag } = (await read(lot)).headers;
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { version_no: { increment: 1 } } });

    const refused = await send({ lotId: Number(lot), unitCode: 'PACKAGE', qty: 20, packageUomId: bag }, etag).expect(409);

    expect(refused.body).toMatchObject({ conflictCause: 'user' });
    expect(await lotOf(lot)).toEqual([null, null]);
  });

  it('다른 창고 LOT · 없는 LOT · 만드는 품목 · 잘못된 수량과 단위는 400 이다', async () => {
    const [lot, elsewhere, made] = [await fx.stock(mat, 'X', 60), await fx.stock(other, 'X', 60), await fx.stock(mat, 'Y', 60)];
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_type_code: 'SEMI_FINISHED' } });
    try {
      const rejected = async (body: object) => (await send({ lotId: Number(lot), unitCode: 'PACKAGE', qty: 20, packageUomId: bag, ...body }, '1').expect(400)).body.errors[0];
      expect(await rejected({ lotId: Number(elsewhere) })).toMatchObject({ field: 'lotId', message: '이 창고에 없는 LOT 입니다. 라벨을 다시 확인하세요.' });
      expect(await rejected({ lotId: 999_999_999 })).toMatchObject({ field: 'lotId' });
      expect(await rejected({ lotId: Number(made) })).toMatchObject({ field: 'lotId', message: '포장 단위는 자재에만 쓸 수 있습니다.' });
      expect(await rejected({ packageUomId: undefined })).toMatchObject({ field: 'packageUomId', code: 'REQUIRED' });
      expect(await rejected({ packageUomId: 999_999_999 })).toMatchObject({ field: 'packageUomId', code: 'INVALID' });
      expect(await rejected({ unitCode: 'CART' })).toMatchObject({ field: 'packageUomId', code: 'INVALID' });
      expect(await rejected({ qty: 0.0000001 })).toMatchObject({ field: 'qty', code: 'RANGE' });
      expect(await rejected({ qty: 1e15 })).toMatchObject({ field: 'qty', code: 'RANGE' });
      await get(await lotNo(elsewhere)).expect(400);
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
  const send = (body: object, etag: string, key: string = randomUUID()) => request(app.getHttpServer()).post(REGISTER)
    .set('Authorization', `Bearer ${pda}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', key).set('If-Match', etag).send(body);
  const register = async (lotId: bigint, body: object) => send({ lotId: Number(lotId), ...body }, (await read(lotId)).headers.etag).expect(200);
  const lotNo = async (lotId: bigint) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).lot_no;

  async function lotOf(lotId: bigint): Promise<(number | null)[]> {
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    return [lot.package_count, lot.qty_per_package?.toNumber() ?? null];
  }

  async function itemOf() {
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items.X } });
    const idOf = (id: bigint | null) => (id === null ? null : Number(id));
    return {
      lotSize: item.default_production_lot_size?.toNumber(), count: item.default_package_count, uom: idOf(item.default_package_uom_id),
      direct: item.pick_package_qty?.toNumber() ?? null, directUom: idOf(item.pick_package_uom_id),
    };
  }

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
