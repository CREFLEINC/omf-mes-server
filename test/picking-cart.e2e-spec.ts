/**
 * 피킹 대차(사용자 승인 2026-12-31) — 피킹할 때 자재를 대차마다 나눠 싣고, 출고 전에 대차 라벨을 찍는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DocumentStateService } from '../src/core/document-state';
import { closePickings } from '../src/core/material-issue/request-lifecycle';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `PCT${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const LOAD = 18;

describe('피킹 대차 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let pda: string;
  let pop: string;
  let prod: Place;
  let mat: Place;
  let workerId: bigint;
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
    ({ worker_id: workerId } = await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } }));
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { cart_load_qty: LOAD } });
  });

  beforeEach(async () => {
    seq += 1;
    prod = await fx.warehouse(fx.ids.p1, `PROD${seq}`);
    mat = await fx.warehouse(fx.ids.p1, `MAT${seq}`);
    await fx.department(`D${seq}`, [prod.warehouseId]);
    pda = await terminalToken(`T${seq}`, mat.warehouseId);
    pop = await terminalToken(`P${seq}`, mat.warehouseId, 'POP');
  });

  afterAll(async () => {
    await prisma.document_issue_log.deleteMany({ where: { target_type_code: 'PICKING_CART' } });
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  it('덜 찬 대차의 빈자리부터 채우고, 나머지는 대차 한 대씩 나눈다', async () => {
    const lots = [await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 50)];
    const order = await orderOf(43);

    await pick(order, lots[0], 11);
    await pick(order, lots[1], 25);
    await pick(order, lots[0], 7);

    // 18개 싣는 대차 — 11개가 있던 1번에 7개가 먼저 실리고 18개가 2번에 실린다.
    expect(await carts(order)).toEqual([
      { no: 1, load: LOAD, lots: [11, 7] }, { no: 2, load: LOAD, lots: [18] }, { no: 3, load: LOAD, lots: [7] },
    ]);
  });

  it('LOT 을 통째로 집어 한 대차에 다 실리면 LOT 을 나누지 않고, 빈자리보다 크면 나눈다', async () => {
    const [small, large] = [await fx.stock(mat, 'X', 10), await fx.stock(mat, 'X', 12)];
    const order = await orderOf(22);

    await pick(order, small, 10);
    expect(await lotIdsOf(order, 1)).toEqual([small]);
    await pick(order, large, 12);

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [10, 8] }, { no: 2, load: LOAD, lots: [4] }]);
    expect(await lotIdsOf(order, 2)).not.toContain(large);
  });

  it('대차로 나르지 않는 자재는 대차를 만들지 않는다', async () => {
    const order = await orderOf(30, 'Y');
    await pick(order, await fx.stock(mat, 'Y', 50), 30);
    expect(await carts(order)).toEqual([]);
  });

  it.each(['마감한', '라벨을 찍은'])('%s 대차에는 더 싣지 않는다', async (state) => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(30);
    await pick(order, lot, 10);
    if (state === '마감한') await prisma.picking_cart.updateMany({ where: { picking_order_id: order }, data: { closed_at: new Date() } });
    else await printed(order, 1);

    await pick(order, lot, 5);

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [10] }, { no: 2, load: LOAD, lots: [5] }]);
  });

  it('인쇄가 실패로 보고된 대차에는 이어서 싣는다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(30);
    await pick(order, lot, 10);
    await printed(order, 1, true);

    await pick(order, lot, 5);

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [10, 5] }]);
  });

  it('라벨을 찍기 전에 자재를 빼면 그 대차의 자리가 비고, 마감도 풀려 다시 채운다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(18);
    await pick(order, lot, 11);
    await pick(order, lot, 7);
    await prisma.picking_cart.updateMany({ where: { picking_order_id: order }, data: { closed_at: new Date() } });

    await unpick(order, [(await lotIdsOf(order, 1))[0]]);
    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [7] }]);
    await pick(order, lot, 11);

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [7, 11] }]);
  });

  it('라벨을 찍은 뒤에 자재를 빼면 그 라벨을 못 쓰게 하고 남은 자재를 새 대차로 옮긴다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(18);
    await pick(order, lot, 11);
    await pick(order, lot, 7);
    const [eleven, seven] = await lotIdsOf(order, 1);
    await printed(order, 1);

    await unpick(order, [eleven]);
    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [], voided: 'UNPICKED' }, { no: 2, load: LOAD, lots: [7] }]);
    expect(await lotIdsOf(order, 2)).toEqual([seven]);

    // 남은 것까지 빼면 새 대차를 만들지 않는다.
    await printed(order, 2);
    await unpick(order, [seven]);
    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [], voided: 'UNPICKED' }, { no: 2, load: LOAD, lots: [], voided: 'UNPICKED' }]);
  });

  it('출고 요청이 닫히면 안 나간 대차를 못 쓰게 한다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const [order, other] = [await orderOf(18), await orderOf(18)];
    await pick(order, lot, 18);
    await pick(other, lot, 18);

    const { source_document_id: requestId } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
    await prisma.$transaction((tx) => closePickings(tx, app.get(DocumentStateService), requestId, null));

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [], voided: 'REQUEST_CLOSED' }]);
    expect(await carts(other)).toEqual([{ no: 1, load: LOAD, lots: [18] }]);
  });

  describe('조회 · 마감 · 라벨', () => {
    it('가득 찬 대차는 바로, 덜 찬 대차는 마감하거나 다 집었을 때 인쇄 목록에 나온다', async () => {
      const lot = await fx.stock(mat, 'X', 80);
      const order = await orderOf(50);
      await pick(order, lot, 25);
      expect(await labels()).toEqual([[1, 18]]);
      expect(await print(order, 2)).toEqual([422, '아직 덜 찬 대차입니다. PDA 에서 대차를 마감한 뒤 라벨을 찍으세요.']);

      expect((await close(order, 2)).body).toMatchObject({ closed: true, printable: true, qty: 7 });
      expect(await labels()).toEqual([[1, 18], [2, 7]]);

      await pick(order, lot, 25);
      expect(await labels()).toEqual([[1, 18], [2, 7], [3, 18], [4, 7]]);
    });

    it('찍으면 발행함으로 옮겨 가고, 라벨 QR · 실은 LOT 번호 · 피킹번호로 찾는다', async () => {
      const lot = await fx.stock(mat, 'X', 50);
      const order = await orderOf(36);
      await pick(order, lot, 36);
      expect(await print(order, 1)).toEqual([201, undefined]);

      expect(await labels()).toEqual([[2, 18]]);
      expect(await labels({ labelState: 'PRINTED' })).toEqual([[1, 18]]);
      const { picking_order_no: no } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
      const cart = await cartOf(order, 1);
      expect(await labels({ code: `OMF-CART|${cart.picking_cart_id}|${no}|1` })).toEqual([[1, 18]]);
      expect(await labels({ code: `OMF-CART|${cart.picking_cart_id}|${no}|2` })).toEqual([]);
      const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: (await lotIdsOf(order, 2))[0] } });
      expect(await labels({ q: lotNo })).toEqual([[2, 18]]);
      expect(await labels({ q: no })).toEqual([[2, 18]]);
    });

    it('못 쓰게 된 대차는 목록에 없고 찍을 수도 마감할 수도 없으며, 스캔하면 이유를 준다', async () => {
      const lot = await fx.stock(mat, 'X', 50);
      const order = await orderOf(18);
      await pick(order, lot, 18);
      await print(order, 1);
      const [loaded] = await lotIdsOf(order, 1);
      await unpick(order, [loaded]);

      expect(await labels({ labelState: 'PRINTED' })).toEqual([]);
      expect(await print(order, 1)).toEqual([422, '못 쓰게 된 대차입니다. 라벨 목록을 새로 고치세요.']);
      expect((await close(order, 1, 409)).body).toMatchObject({ code: 'STATE_LOCKED', message: '못 쓰는 대차 라벨입니다. 라벨을 떼고 새 라벨을 붙이세요.' });
      expect((await get(order, 1)).body).toMatchObject({ statusCode: 'VOIDED', voidReasonCode: 'UNPICKED', printable: false, lots: [] });
    });

    it('덜 찬 대차를 마감하면 라벨을 찍을 수 있고, 다시 눌러도 그대로다', async () => {
      const lot = await fx.stock(mat, 'X', 50);
      const order = await orderOf(36);
      await pick(order, lot, 7);
      expect((await get(order, 1)).body).toMatchObject({ closed: false, printable: false });

      for (let times = 0; times < 2; times += 1) expect((await close(order, 1)).body).toMatchObject({ closed: true, printable: true, qty: 7 });
      expect(await prisma.audit_event.count({ where: { target_type_code: 'PICKING_CART', target_id: (await cartOf(order, 1)).picking_cart_id, event_type_code: 'CLOSE' } })).toBe(1);
    });

    it('실은 자재가 없는 대차는 마감하지 않는다', async () => {
      const lot = await fx.stock(mat, 'X', 50);
      const order = await orderOf(18);
      await pick(order, lot, 5);
      await unpick(order, await lotIdsOf(order, 1));
      expect((await close(order, 1, 409)).body).toMatchObject({ code: 'STATE_LOCKED', message: '실은 자재가 없는 대차입니다.' });
    });

    it('대차 조회는 실은 LOT · 나가는 창고 · 도착 위치를 주고, 다른 공장 단말은 못 읽는다', async () => {
      const lot = await fx.stock(mat, 'X', 18);
      const order = await orderOf(18);
      await pick(order, lot, 18);

      const { body } = await get(order, 1);
      expect(body).toMatchObject({
        cartNo: 1, statusCode: 'READY', printable: true, closed: false, qty: 18, cartLoadQty: LOAD, lots: [{ lotId: Number(lot), qty: 18 }],
        sourceWarehouse: { warehouseId: Number(mat.warehouseId) }, labelIssue: null, goodsIssueId: null,
      });
      expect(body.destination.warehouseCode).toBe(`${PREFIX}-PROD${body.sourceWarehouse.warehouseCode.slice(`${PREFIX}-MAT`.length)}`);
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-carts/{pickingCartId}');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      const plant = await fx.plant(`F${seq}`);
      const foreign = await terminalToken(`F${seq}`, (await fx.warehouse(plant, `FW${seq}`)).warehouseId, 'MOBILE', plant);
      await get(order, 1, foreign, 401);
    });
  });

  /** 창고 POP 의 대차 라벨 — [대차 번호, 수량]. */
  async function labels(query: object = {}): Promise<number[][]> {
    const { body } = await request(app.getHttpServer()).get('/api/logistics/print-labels').query({ kind: 'CART', sort: 'OLDEST', ...query })
      .set('Authorization', `Bearer ${pop}`).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/print-labels');
    expect(validate(body) ? [] : validate.errors).toEqual([]);
    const rows = (body.items as { cart: { cartNo: number; qty: number } | null }[]).flatMap((row) => (row.cart === null ? [] : [[row.cart.cartNo, row.cart.qty]]));
    expect(body.kindCounts.cart).toBeGreaterThanOrEqual(rows.length);
    return rows.sort(([a], [b]) => a - b);
  }

  /** POP 의 라벨 인쇄 — [응답 상태, 거절 문구]. */
  async function print(order: bigint, no: number): Promise<[number, string | undefined]> {
    const { status, body } = await request(app.getHttpServer()).post('/api/app/document-issues')
      .set('Authorization', `Bearer ${pop}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'GOODS_ISSUE_QR', targets: [{ targetTypeCode: 'PICKING_CART', targetId: Number((await cartOf(order, no)).picking_cart_id) }] });
    return [status, body.errors?.[0]?.message];
  }

  const close = async (order: bigint, no: number, status = 200) => send(`picking-carts/${(await cartOf(order, no)).picking_cart_id}:close`, {}).expect(status);

  const get = async (order: bigint, no: number, token = pda, status = 200) =>
    request(app.getHttpServer()).get(`/api/logistics/picking-carts/${(await cartOf(order, no)).picking_cart_id}`).set('Authorization', `Bearer ${token}`).expect(status);

  /** 대차 번호 순 — 실은 수량(집은 순서)과 못 쓰게 된 이유. */
  async function carts(order: bigint) {
    const rows = await prisma.picking_cart.findMany({
      where: { picking_order_id: order }, include: { picking_cart_lot: { orderBy: { lot_id: 'asc' } } }, orderBy: { cart_no: 'asc' },
    });
    return rows.map((row) => ({
      no: row.cart_no, load: row.cart_load_qty.toNumber(), lots: row.picking_cart_lot.map((lot) => lot.qty.toNumber()),
      ...(row.void_reason_code === null ? {} : { voided: row.void_reason_code }),
    }));
  }

  async function cartOf(order: bigint, no: number) {
    return prisma.picking_cart.findUniqueOrThrow({
      where: { picking_order_id_cart_no: { picking_order_id: order, cart_no: no } }, include: { picking_cart_lot: { orderBy: { lot_id: 'asc' } } },
    });
  }

  const lotIdsOf = async (order: bigint, no: number) => (await cartOf(order, no)).picking_cart_lot.map((lot) => lot.lot_id);

  async function printed(order: bigint, no: number, failed = false): Promise<void> {
    await prisma.document_issue_log.create({
      data: {
        document_type_code: 'GOODS_ISSUE_QR', target_type_code: 'PICKING_CART', target_id: (await cartOf(order, no)).picking_cart_id, issued_by: fx.ids.user,
        ...(failed ? { print_outcome_code: 'FAILED', print_failure_reason: '용지 없음', print_reported_at: new Date(), print_reported_worker_id: workerId } : {}),
      },
    });
  }

  async function orderOf(qty: number, item: ItemKey = 'X'): Promise<bigint> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${++seq}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: mat.warehouseId, destination_location_id: prod.locationId, released_at: new Date(),
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items[item], requested_qty: qty, uom_id: fx.ids.uom }] },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${seq}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: mat.warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    });
    return order.picking_order_id;
  }

  function send(path: string, body: object): request.Test {
    return request(app.getHttpServer()).post(`/api/logistics/${path}`)
      .set('Authorization', `Bearer ${pda}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID()).send(body);
  }

  const moments = () => ({ businessDate: '2026-12-31', occurredAt: new Date().toISOString() });

  async function pick(order: bigint, lotId: bigint, qty: number): Promise<void> {
    const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    await send(`picking-orders/${order}:pick-item`, { ...moments(), lotNo, qty }).expect(200);
  }

  async function unpick(order: bigint, lotIds: bigint[]): Promise<void> {
    const { picking_line_id: lineId } = await prisma.picking_cart_lot.findFirstOrThrow({ where: { lot_id: lotIds[0], picking_cart: { picking_order_id: order, voided_at: null } } });
    await send(`picking-orders/${order}/lines/${lineId}:unpick-lots`, { ...moments(), lotIds: lotIds.map(Number) }).expect(200);
  }

  async function terminalToken(code: string, warehouseId: bigint, type = 'MOBILE', plantId = fx.ids.p1): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId),
    });
  }
});
