/**
 * PDA 「실재고 부족」(사용자 승인 2027-01-01) — 실물이 없는 수량을 묶어 가용에서 빼고, 찾으면 되돌린다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `SSH${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;

describe('실재고 부족 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let mat: Place;
  let pda: string;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    const { role_id: roleId } = await prisma.user_role.findFirstOrThrow({ where: { app_user_id: fx.ids.user } });
    await prisma.role_permission.createMany({ data: ['W-01-07', 'W-01-12'].map((code) => ({ role_id: roleId, permission_code: code })), skipDuplicates: true });
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
  });

  beforeEach(async () => {
    seq += 1;
    mat = await fx.warehouse(fx.ids.p1, `MAT${seq}`);
    pda = await terminalToken(`T${seq}`, mat.warehouseId);
  });

  afterAll(async () => {
    await prisma.inventory_adjustment_line.deleteMany({ where: { inventory_adjustment: { inventory_adjustment_no: { startsWith: PREFIX } } } });
    await prisma.inventory_adjustment.deleteMany({ where: { inventory_adjustment_no: { startsWith: PREFIX } } });
    await prisma.stock_shortage.deleteMany({ where: { warehouse: { warehouse_code: { startsWith: PREFIX } } } });
    await prisma.lot_hold.deleteMany({ where: { held_by: fx.ids.user } });
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  it('위치 · 품목의 가용을 모두 묶고, LOT 하나를 취소하면 그 LOT 만 되돌린다', async () => {
    const [a, b] = [await fx.stock(mat, 'X', 30), await fx.stock(mat, 'X', 20)];
    const other = await fx.stock(mat, 'Y', 7);

    const made = await record({ expectedQty: 50 });
    expect(made.status).toBe(201);
    expect(contractValidator('logistics-01자재창고.json', 'POST /inventory/stock-shortages', 201)(made.body)).toBe(true);
    expect(made.body.lots.map((lot: { lotId: number; qty: number }) => [lot.lotId, lot.qty])).toEqual([[Number(a), 30], [Number(b), 20]]);
    expect(await qty(a)).toEqual([30, 30, 0]);
    expect(await qty(other)).toEqual([7, 0, 7]);

    const cancelled = await cancel(a);
    expect([cancelled.status, cancelled.body]).toEqual([200, { lotId: Number(a), locationId: Number(mat.locationId), releasedQty: 30 }]);
    expect([await qty(a), await qty(b)]).toEqual([[30, 0, 30], [20, 20, 0]]);
    expect((await cancel(a)).body.errors[0].code).toBe('STATE_LOCKED');
  });

  it('같은 저장을 다시 보내면 처음 응답을 주고 두 번 묶지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const key = randomUUID();
    const [first, again] = [await record({ expectedQty: 30 }, key), await record({ expectedQty: 30 }, key)];
    expect([again.status, again.body]).toEqual([first.status, first.body]);
    expect(await qty(lot)).toEqual([30, 30, 0]);
  });

  it('화면에서 본 수량과 다르면 409 로 지금 수량을 알리고 아무것도 묶지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const refused = await record({ expectedQty: 25 });
    expect(refused.status).toBe(409);
    expect(contractValidator('logistics-01자재창고.json', 'POST /inventory/stock-shortages', 409)(refused.body)).toBe(true);
    expect(refused.body).toMatchObject({ code: 'SHORTAGE_QTY_CHANGED', meta: { availableQty: 30 } });
    expect(await qty(lot)).toEqual([30, 0, 30]);
  });

  it('보류한 LOT 은 이미 집을 수 없어 묶지 않는다', async () => {
    const [free, held] = [await fx.stock(mat, 'X', 30), await fx.stock(mat, 'X', 20)];
    await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'ETC', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
    expect((await record({ expectedQty: 30 })).status).toBe(201);
    expect([await qty(free), await qty(held)]).toEqual([[30, 30, 0], [20, 0, 20]]);
  });

  it('동시에 둘이 적어도 한 번만 묶는다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const results = await Promise.all([record({ expectedQty: 30 }), record({ expectedQty: 30 })]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 400]);
    expect(await qty(lot)).toEqual([30, 30, 0]);
  });

  it('재고 조회는 보류와 따로 싣고, 보유 = 예약 + 피킹 + 보류 + 실재고 부족 + 가용이 맞는다', async () => {
    const held = await fx.stock(mat, 'X', 20);
    await fx.stock(mat, 'X', 30);
    await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'ETC', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
    await record({ expectedQty: 30 });
    const numbers = { onHandQty: 50, reservedQty: 0, pickedQty: 0, blockedQty: 20, availableQty: 0 };

    const balances = await request(app.getHttpServer()).get('/api/inventory/balances').set('Cookie', fx.cookie)
      .query({ warehouseId: Number(mat.warehouseId), itemId: Number(fx.items.X) });
    expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/balances')(balances.body)).toBe(true);
    expect(balances.body).toMatchObject({ summary: { onHandQty: 50, blockedQty: 20, shortageQty: 30, availableQty: 0 }, items: [{ ...numbers, shortageQty: 30 }] });

    const stocks = await request(app.getHttpServer()).get('/api/inventory/material-stocks').set('Cookie', fx.cookie)
      .query({ plantId: Number(fx.ids.p1), warehouseId: Number(mat.warehouseId), size: 200 });
    expect(stocks.body.items.find((row: { itemId: number }) => row.itemId === Number(fx.items.X))).toMatchObject({ ...numbers, stockShortageQty: 30 });
  });

  describe('피킹 스캔', () => {
    it('부족으로 적힌 LOT 은 적힌 위치를 알리며 막고, 취소하면 집힌다 — 보류가 걸렸으면 보류가 먼저다', async () => {
      const lot = await fx.stock(mat, 'X', 30);
      const order = await orderOf(50);
      await record({ expectedQty: 30 });

      const refused = await pick(order, lot);
      expect(refused.status).toBe(409);
      expect(contractValidator('logistics-01자재창고.json', 'POST /logistics/picking-orders/{pickingOrderId}:pick-item', 409)(refused.body)).toBe(true);
      const place = { locationId: Number(mat.locationId), shortageQty: 30 };
      expect(refused.body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'SHORTAGE_RECORDED', locations: [place] } });
      expect((await pick(order, lot, mat.locationId)).body).toMatchObject({ meta: { reasonCode: 'SHORTAGE_RECORDED', locations: [place] } });

      // 50 요청에 집을 것이 없다 — 그중 30 은 적힌 부족 때문이다.
      const detail = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${order}`).set('Authorization', `Bearer ${pda}`);
      expect(detail.body.items).toMatchObject([{ noStockQty: 50, shortageQty: 30 }]);

      const hold = await prisma.lot_hold.create({ data: { lot_id: lot, reason_code: 'ETC', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
      expect((await pick(order, lot)).body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'HELD' } });
      await prisma.lot_hold.delete({ where: { lot_hold_id: hold.lot_hold_id } });

      await cancel(lot);
      expect((await pick(order, lot)).status).toBe(200);
      expect(await picked(lot)).toEqual([[Number(mat.locationId), 30]]);
    });

    it('집을 위치가 하나 남았어도 다른 위치에 부족이 적혀 있으면 어디서 집는지 묻는다', async () => {
      const lot = await fx.stock(mat, 'X', 30);
      const order = await orderOf(50);
      await record({ expectedQty: 30 });
      const shelf = await prisma.location.create({ data: { warehouse_id: mat.warehouseId, location_code: `${PREFIX}-S${seq}`, location_name: '다른 선반', location_type_code: 'DEFAULT' } });
      const { inventory_balance_id: _id, available_qty: _available, ...same } = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lot } });
      await prisma.inventory_balance.create({ data: { ...same, location_id: shelf.location_id, on_hand_qty: 10, blocked_qty: 0 } });

      const asked = await pick(order, lot);
      expect(contractValidator('logistics-01자재창고.json', 'POST /logistics/picking-orders/{pickingOrderId}:pick-item', 409)(asked.body)).toBe(true);
      expect(asked.body).toMatchObject({
        code: 'LOT_LOCATION_REQUIRED',
        meta: { locations: [{ locationId: Number(shelf.location_id), qty: 10 }], shortageLocations: [{ locationId: Number(mat.locationId), shortageQty: 30 }] },
      });
      expect((await pick(order, lot, shelf.location_id)).status).toBe(200);
      expect(await picked(lot)).toEqual([[Number(shelf.location_id), 10]]);
    });
  });

  describe('재고 조정 반영', () => {
    it('조정한 LOT 의 기록을 같은 저장에서 풀고, 덜 줄인 만큼은 다시 가용이 된다 — 조정하지 않은 LOT 은 그대로다', async () => {
      const [a, b] = [await fx.stock(mat, 'X', 30), await fx.stock(mat, 'X', 20)];
      await record({ expectedQty: 50 });

      const adjustmentId = await adjust(a, -18);

      expect([await qty(a), await qty(b)]).toEqual([[12, 0, 12], [20, 20, 0]]);
      const lines = await prisma.stock_shortage_line.findMany({ where: { lot_id: { in: [a, b] } }, orderBy: { lot_id: 'asc' } });
      expect(lines.map((line) => [line.status_code, line.inventory_adjustment_id])).toEqual([['ADJUSTED', adjustmentId], ['OPEN', null]]);
      expect((await cancel(a)).body.errors[0].code).toBe('STATE_LOCKED');

      const all = await list({});
      expect(contractValidator('logistics-01자재창고.json', 'GET /inventory/stock-shortages')(all.body)).toBe(true);
      expect(all.body.items.map((line: { lotId: number; qty: number; statusCode: string }) => [line.lotId, line.qty, line.statusCode]))
        .toEqual([[Number(b), 20, 'OPEN'], [Number(a), 30, 'ADJUSTED']]);
      expect((await list({ statusCode: 'OPEN' })).body).toMatchObject({ page: { total: 1 }, items: [{ lotId: Number(b), workerNo: WORKER_NO, reasonCode: 'NOT_FOUND' }] });
      expect((await list({ lotId: Number(a), statusCode: 'OPEN' })).body.items).toEqual([]);
    });

    it('반영이 거절되면 기록도 풀리지 않는다', async () => {
      const lot = await fx.stock(mat, 'X', 30);
      await record({ expectedQty: 30 });
      await adjust(lot, -31, 400);
      expect(await qty(lot)).toEqual([30, 30, 0]);
      expect(await prisma.stock_shortage_line.count({ where: { lot_id: lot, status_code: 'OPEN' } })).toBe(1);
    });
  });

  it('다른 창고의 PDA 는 적지도 풀지도 못한다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const outsider = await terminalToken(`O${seq}`, (await fx.warehouse(fx.ids.p1, `OTH${seq}`)).warehouseId);
    expect((await record({ expectedQty: 30 }, randomUUID(), outsider)).status).toBe(401);
    expect((await record({ expectedQty: 30 })).status).toBe(201);
    expect((await cancel(lot, outsider)).status).toBe(401);
  });

  function post(path: string, body: object, token: string, key: string = randomUUID()): request.Test {
    return request(app.getHttpServer()).post(`/api/inventory/${path}`).set('Authorization', `Bearer ${token}`)
      .set('X-Worker-No', WORKER_NO).set('Idempotency-Key', key).send(body);
  }
  function record(body: { expectedQty: number }, key?: string, token = pda): request.Test {
    return post('stock-shortages', { locationId: Number(mat.locationId), itemId: Number(fx.items.X), reasonCode: 'NOT_FOUND', ...body }, token, key);
  }
  function cancel(lotId: bigint, token = pda): request.Test {
    return post('stock-shortages:cancel', { lotId: Number(lotId), locationId: Number(mat.locationId) }, token);
  }
  async function pick(order: bigint, lotId: bigint, locationId?: bigint): Promise<request.Response> {
    const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    return request(app.getHttpServer()).post(`/api/logistics/picking-orders/${order}:pick-item`).set('Authorization', `Bearer ${pda}`)
      .set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ lotNo, businessDate: '2027-01-01', occurredAt: new Date().toISOString(), ...(locationId === undefined ? {} : { locationId: Number(locationId) }) });
  }
  async function picked(lotId: bigint): Promise<number[][]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot: { OR: [{ lot_id: lotId }, { parent_lot_id: lotId }] }, picked_qty: { gt: 0 } } });
    return rows.map((row) => [Number(row.location_id), row.picked_qty.toNumber()]);
  }
  async function orderOf(requested: number): Promise<bigint> {
    const no = randomUUID().slice(0, 8);
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${no}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: mat.warehouseId, destination_location_id: mat.locationId, released_at: new Date(),
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items.X, requested_qty: requested, uom_id: fx.ids.uom }] },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${no}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: mat.warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    });
    return order.picking_order_id;
  }
  function list(query: object): request.Test {
    return request(app.getHttpServer()).get('/api/inventory/stock-shortages').set('Cookie', fx.cookie)
      .query({ plantId: Number(fx.ids.p1), warehouseId: Number(mat.warehouseId), ...query });
  }
  async function adjust(lotId: bigint, adjustmentQty: number, status = 200): Promise<bigint> {
    const balance = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lotId, location_id: mat.locationId } });
    const made = await prisma.inventory_adjustment.create({
      data: {
        inventory_adjustment_no: `${PREFIX}-ADJ-${randomUUID().slice(0, 8)}`, reason_code: 'COUNT_DIFFERENCE', status_code: 'REGISTERED',
        inventory_adjustment_line: { create: {
          line_no: 1, location_id: mat.locationId, item_id: fx.items.X, lot_id: lotId, uom_id: balance.uom_id, adjustment_qty: adjustmentQty,
          quality_status_code: balance.quality_status_code, inventory_status_code: balance.inventory_status_code, reason_code: 'COUNT_DIFFERENCE',
        } },
      },
    });
    const res = await request(app.getHttpServer()).post(`/api/inventory/adjustments/${made.inventory_adjustment_id}:post`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', '"1"').send({ businessDate: '2027-01-01', occurredAt: '2027-01-01T03:00:00Z' });
    expect([res.status, res.body.errors?.[0]?.code]).toEqual([status, status === 200 ? undefined : 'NEGATIVE_BALANCE']);
    return made.inventory_adjustment_id;
  }
  /** [보유, 묶임, 가용]. */
  async function qty(lotId: bigint): Promise<number[]> {
    const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lotId, location_id: mat.locationId } });
    return [row.on_hand_qty, row.blocked_qty, row.available_qty].map(Number);
  }
  async function terminalToken(code: string, warehouseId: bigint): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
