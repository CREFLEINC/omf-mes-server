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
    // 자재 창고 → 생산 창고 출고는 이동 중으로 나간다.
    await prisma.warehouse.update({ where: { warehouse_id: prod.warehouseId }, data: { warehouse_type_code: 'PRODUCTION' } });
    await prisma.warehouse.update({ where: { warehouse_id: mat.warehouseId }, data: { warehouse_type_code: 'MATERIAL' } });
    pda = await terminalToken(`T${seq}`, mat.warehouseId);
    pop = await terminalToken(`P${seq}`, mat.warehouseId, 'POP');
  });

  afterAll(async () => {
    await prisma.document_issue_log.deleteMany({ where: { OR: [{ issued_by: fx.ids.user }, { target_type_code: 'PICKING_CART' }] } });
    await prisma.document_cancellation.deleteMany({ where: { cancelled_worker_id: workerId } });
    await prisma.lot_hold.deleteMany({ where: { held_by: fx.ids.user } });
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: WORKER_NO } } });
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

  it('마감한 대차에도 이어 싣고, 마감은 풀린다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(30);
    await pick(order, lot, 10);
    await close(order, 1);

    expect(await pick(order, lot, 5)).toEqual([]);

    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [10, 5] }]);
    expect((await get(order, 1)).body).toMatchObject({ closed: false, printable: false });
  });

  it('라벨을 찍은 대차에 이어 실으면 그 라벨을 못 쓰게 하고 새 번호로 옮긴다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(30);
    await pick(order, lot, 10);
    await printed(order, 1);

    expect(await pick(order, lot, 12)).toEqual([{ oldCartNo: 1, newCartNo: 2, qty: 18 }]);

    expect(await carts(order)).toEqual([
      { no: 1, load: LOAD, lots: [], voided: 'RELOADED' }, { no: 2, load: LOAD, lots: [10, 8] }, { no: 3, load: LOAD, lots: [4] },
    ]);
  });

  describe('덜 찬 대차를 하나만 남긴다', () => {
    const live = async (order: bigint) => (await carts(order)).filter((cart) => !('voided' in cart)).map((cart) => [cart.no, cart.lots]);

    /** 18 · 6 에서 18개 대차의 자재 11개를 빼 7 · 6 으로 만든다. */
    async function sevenAndSix() {
      const [a, b, c] = [await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 50)];
      const order = await orderOf(24);
      await pick(order, a, 11);
      await pick(order, a, 7);
      await pick(order, b, 6);
      const [eleven] = await lotIdsOf(order, 1);
      return { order, a, b, c, eleven };
    }

    it('17 · 6 이면 6개 대차에서 1개를 꺼내 18 · 5 로 만들고, 집은 수량과 재고는 그대로다', async () => {
      const { order, a, b, c, eleven } = await sevenAndSix();
      await unpick(order, [eleven]);
      expect(await live(order)).toEqual([[1, [7]], [2, [6]]]);

      expect(await pick(order, c, 10)).toEqual([]);

      const after = await live(order);
      expect(after.map(([, lots]) => (lots as number[]).reduce((sum, qty) => sum + qty, 0))).toEqual([18, 5]);
      expect(await pickedOf([a, b, c])).toEqual([[50, 7, 7], [50, 6, 6], [50, 10, 10]]);
      // 나간 수량도 대차에 적힌 그대로다.
      await close(order, 2);
      const { body } = await issue([await idOf(order, 1), await idOf(order, 2)]);
      expect(body.items.map((cart: { qty: number }) => cart.qty)).toEqual([18, 5]);
      expect(await pickedOf([a, b, c])).toEqual([[43, 0, 7], [44, 0, 6], [40, 0, 10]]);
    });

    it('라벨을 찍은 대차끼리면 둘 다 새 번호로 옮기고 알린다', async () => {
      const { order, c, eleven } = await sevenAndSix();
      await unpick(order, [eleven]);
      await printed(order, 1);
      await printed(order, 2);

      expect(await pick(order, c, 10)).toEqual([{ oldCartNo: 1, newCartNo: 3, qty: 18 }, { oldCartNo: 2, newCartNo: 4, qty: 5 }]);
      expect((await live(order)).map(([no]) => no)).toEqual([3, 4]);
    });

    it('다 옮길 수 있으면 LOT 을 나누지 않고 통째로 옮긴다', async () => {
      const { order, b, c, eleven } = await sevenAndSix();
      await unpick(order, [eleven]);
      const [six] = await lotIdsOf(order, 2);

      await pick(order, c, 3);

      expect(await live(order)).toEqual([[1, [7, 6, 3]], [2, []]]);
      expect(await lotIdsOf(order, 1)).toContain(six);
      expect(await pickedOf([b])).toEqual([[50, 6, 6]]);
    });

    it('⭐ 대신 집을 재고가 없으면 마감할 때 모은다 — 7 · 6 이면 13 한 대, 비운 대차를 마감해도 옮겨 간 대차를 준다', async () => {
      const { order, a, b, eleven } = await sevenAndSix();
      await printed(order, 1);
      await printed(order, 2);
      await unpick(order, [eleven]);
      expect(await live(order)).toEqual([[2, [6]], [3, [7]]]);

      const { body } = await close(order, 2);

      const validate = contractValidator('logistics-01자재창고.json', 'POST /logistics/picking-carts/{pickingCartId}:close');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      expect(body).toMatchObject({ cartNo: 3, qty: 13, closed: true, printable: true, changedCarts: [{ oldCartNo: 2, newCartNo: 4, qty: 0 }] });
      const { body: out } = await issue([await idOf(order, 3)]);
      expect(out.items.map((cart: { qty: number }) => cart.qty)).toEqual([13]);
      expect(await pickedOf([a, b])).toEqual([[43, 0, 7], [44, 0, 6]]);
    });

    it('마감할 때 한 대가 가득 차면 나머지 덜 찬 대차를 마감한다', async () => {
      const { order, a, b, c, eleven } = await sevenAndSix();
      const [six] = await lotIdsOf(order, 2);
      const hold = await prisma.lot_hold.create({ data: { lot_id: six, reason_code: 'OTHER', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
      await unpick(order, [eleven]);
      await pick(order, c, 9);
      await prisma.lot_hold.delete({ where: { lot_hold_id: hold.lot_hold_id } });

      expect((await close(order, 1)).body).toMatchObject({ cartNo: 1, qty: 18, changedCarts: [] });

      expect((await get(order, 2)).body).toMatchObject({ qty: 4, closed: true, printable: true });
      expect(await pickedOf([a, b, c])).toEqual([[50, 7, 7], [50, 6, 6], [50, 9, 9]]);
    });

    it('⭐ 피킹을 빼면 라벨을 찍고 마감한 덜 찬 대차도 못 나가고, 다시 채우면 18 · 5 로 나간다', async () => {
      const { order, c } = await sevenAndSix();
      await close(order, 2);
      await printed(order, 2);
      await unpick(order, [(await lotIdsOf(order, 1))[0]]);
      await unpick(order, await lotIdsOf(order, 1));

      const six = await idOf(order, 2);
      expect((await issue([six], 409)).body).toMatchObject({ code: 'STATE_LOCKED', message: '덜 찬 대차입니다. 자재를 마저 피킹하거나 대차를 마감한 뒤 출고하세요.' });
      await pick(order, c, 17);
      const left = await live(order);
      expect(left.map(([, lots]) => (lots as number[]).reduce((sum, qty) => sum + qty, 0)).sort()).toEqual([18, 5]);
    });

    it('대신 집지 않기로 하면, 다시 마감한 대차가 붙여 둔 라벨 그대로 나간다', async () => {
      const { order } = await sevenAndSix();
      await printed(order, 2);
      for (const lotId of await lotIdsOf(order, 1)) await unpick(order, [lotId]);
      await issue([await idOf(order, 2)], 409);

      expect((await close(order, 2)).body).toMatchObject({ cartNo: 2, qty: 6, changedCarts: [] });
      await issue([await idOf(order, 2)]);
    });

    it('보류가 걸린 LOT 은 나누지 않는다', async () => {
      const { order, c, eleven } = await sevenAndSix();
      await unpick(order, [eleven]);
      const [six] = await lotIdsOf(order, 2);
      await prisma.lot_hold.create({ data: { lot_id: six, reason_code: 'OTHER', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });

      await pick(order, c, 10);

      expect(await live(order)).toEqual([[1, [7, 10]], [2, [6]]]);
      expect(await lotIdsOf(order, 2)).toEqual([six]);
    });
  });

  it('이미 출고한 대차에는 이어 싣지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await orderOf(30);
    await pick(order, lot, 10);
    await close(order, 1);
    await issue([await idOf(order, 1)]);

    await pick(order, lot, 5);
    expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [10] }, { no: 2, load: LOAD, lots: [5] }]);
  });

  it('동시에 집어도 한 대차를 넘겨 싣지 않는다', async () => {
    const lots = [await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 50)];
    const order = await orderOf(40);
    await pick(order, lots[0], 10);
    await printed(order, 1);

    await Promise.all([pick(order, lots[0], 7), pick(order, lots[1], 9)]);

    const live = (await carts(order)).filter((cart) => !('voided' in cart)).map((cart) => cart.lots.reduce((sum, qty) => sum + qty, 0));
    expect(live).toEqual([18, 8]);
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

      // 마감한 2번의 빈자리(11)부터 채운다.
      await pick(order, lot, 25);
      expect(await labels()).toEqual([[1, 18], [2, 18], [3, 14]]);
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

  describe('LOT 라벨 목록', () => {
    /** 라벨이 붙은 11개들이 박스에서 7개를 나눠 집고, 이어서 박스에 남은 4개 중 `rest` 개를 집는다. */
    async function openedBox(item: ItemKey, rest: number): Promise<{ order: bigint; box: bigint }> {
      const box = await fx.stock(mat, item, 11);
      await lotLabel(box);
      const order = await orderOf(LOAD, item);
      await pick(order, box, 7);
      await pick(order, box, rest);
      return { order, box };
    }
    const lotLabel = (lotId: bigint) => prisma.document_issue_log.create({
      data: { document_type_code: 'MATERIAL_LOT_LABEL', target_type_code: 'LOT', target_id: lotId, print_outcome_code: 'PENDING', issued_by: fx.ids.user },
    });

    /** 박스와 그 박스에서 나눈 LOT 의 줄 종류. */
    async function kinds(box: bigint, labelState = 'UNPRINTED'): Promise<string[]> {
      const { body } = await request(app.getHttpServer()).get('/api/logistics/split-material-lots').query({ plantId: Number(fx.ids.p1), size: 200, labelState })
        .set('Authorization', `Bearer ${pop}`).expect(200);
      const family = (await prisma.lot.findMany({ where: { OR: [{ lot_id: box }, { parent_lot_id: box }] } })).map((lot) => Number(lot.lot_id));
      return (body.items as { lotId: number; rowKind: string }[]).filter((row) => family.includes(row.lotId)).map((row) => row.rowKind).sort();
    }

    it('대차에 실은 LOT 은 나눈 것도 박스째 실은 것도 나오지 않고, 대차에서 내리면 나온다', async () => {
      const { order, box } = await openedBox('X', 4);
      expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [4, 7] }]);
      expect(await kinds(box)).toEqual([]);

      const { source_document_id: requestId } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
      await prisma.$transaction((tx) => closePickings(tx, app.get(DocumentStateService), requestId, null));
      expect(await kinds(box)).toEqual(['REMAINING_PARENT', 'SPLIT']);
    });

    it('선반에 남은 박스와 대차로 나르지 않는 자재는 그대로 나오고, 이미 찍은 LOT 은 찍음 보기에 남는다', async () => {
      const { order, box } = await openedBox('X', 3);
      expect(await kinds(box)).toEqual(['REMAINING_PARENT']);
      expect(await kinds((await openedBox('Y', 4)).box)).toEqual(['REMAINING_PARENT', 'SPLIT']);

      await lotLabel((await lotIdsOf(order, 1))[0]);
      expect(await kinds(box, 'PRINTED')).toContain('SPLIT');
    });

    it('작업자가 PDA 에서 본 출고 요청 번호로 대차 · 소포장 · 묶음 라벨을 출고 전후 모두 찾는다(사용자 결정 2027-01-01)', async () => {
      const requestNoOf = async (order: bigint) => {
        const { source_document_id: id } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
        return (await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: id } })).issue_request_no;
      };
      /** 찾은 라벨 — [종류, 응답의 출고 요청 번호]. */
      const found = async (q: string) => {
        const { body } = await request(app.getHttpServer()).get('/api/logistics/print-labels').query({ q }).set('Authorization', `Bearer ${pop}`).expect(200);
        const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/print-labels');
        expect(validate(body) ? [] : validate.errors).toEqual([]);
        type Row = { kind: string; cart: { issueRequestNo: string } | null; split: { pickingOrder: { issueRequestNo: string } } | null };
        return (body.items as Row[]).map((row) => [row.kind, row.cart?.issueRequestNo ?? row.split?.pickingOrder.issueRequestNo]);
      };
      const cart = await loadedOrder();
      const cartNo = await requestNoOf(cart);
      expect(await found(cartNo)).toEqual([['CART', cartNo]]);
      await issue([await idOf(cart, 1)]);
      expect(await found(cartNo)).toEqual([['CART', cartNo]]);

      const bag = await orderOf(5, 'Y');
      await pick(bag, await fx.stock(mat, 'Y', 50), 5);
      const bagNo = await requestNoOf(bag);
      expect(await found(bagNo)).toEqual([['SPLIT', bagNo]]);
      const line = await prisma.picking_line.findFirstOrThrow({ where: { picking_order_id: bag } });
      const split = await prisma.lot.findFirstOrThrow({ where: { source_type_code: 'PICKING_SPLIT', source_id: line.picking_line_id } });
      const { body } = await send('goods-issues', {
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(bag), sourceWarehouseId: Number(mat.warehouseId),
        issuedAt: new Date().toISOString(), postImmediately: true, ...moments(),
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(split.lot_id), issueQty: 5, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      }).expect(201);
      expect(await found(bagNo)).toEqual([['SPLIT', bagNo]]);
      // 같은 출고를 묶음으로 보냈으면 소포장 대신 묶음 라벨 한 장이다.
      await prisma.goods_issue.update({ where: { goods_issue_id: BigInt(body.goodsIssue.goodsIssueId) }, data: { bundled: true } });
      expect(await found(bagNo)).toEqual([['BUNDLE', undefined]]);
    });
  });

  describe('출고', () => {
    it('스캔한 대차마다 묶음 출고 한 건을 만들고, 실은 LOT 을 나누지 않고 그대로 낸다', async () => {
      const order = await orderOf(36);
      for (let times = 0; times < 2; times += 1) await pick(order, await fx.stock(mat, 'X', LOAD), LOAD);
      const loaded = [await lotIdsOf(order, 1), await lotIdsOf(order, 2)];
      // 실은 뒤에 품목의 대차 수량을 바꿔도 이미 실은 대차는 그대로다.
      await prisma.item.update({ where: { item_id: fx.items.X }, data: { cart_load_qty: 5 } });
      const { body } = await issue([await idOf(order, 2), await idOf(order, 1)]);
      await prisma.item.update({ where: { item_id: fx.items.X }, data: { cart_load_qty: LOAD } });

      const validate = contractValidator('logistics-01자재창고.json', 'POST /logistics/picking-carts:issue');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      expect(body.items.map((cart: { cartNo: number; statusCode: string }) => [cart.cartNo, cart.statusCode])).toEqual([[2, 'ISSUED'], [1, 'ISSUED']]);
      for (const [index, cart] of [[1, body.items[0]], [0, body.items[1]]]) {
        const made = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: cart.goodsIssueId }, include: { goods_issue_line: true } });
        expect(made).toMatchObject({ status_code: 'POSTED', bundled: true, in_transit: true });
        expect(made.goods_issue_line.map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[loaded[index][0], LOAD]]);
      }
      const { picking_line: [line], status_code: closed } = await prisma.picking_order.findUniqueOrThrow({
        where: { picking_order_id: order }, include: { picking_line: { include: { material_issue_request_line: true } } },
      });
      expect([line.material_issue_request_line?.issued_qty.toNumber(), closed]).toEqual([36, 'POSTED']);

      // 대차 라벨이 이미 있으므로 묶음 라벨은 따로 나오지 않는다.
      const bundles = await request(app.getHttpServer()).get('/api/logistics/goods-issue-bundles').query({ labelState: 'UNPRINTED', plantId: Number(fx.ids.p1) }).set('Authorization', `Bearer ${pop}`).expect(200);
      expect(bundles.body.items).toEqual([]);
      expect(await labels()).toEqual([[1, 18], [2, 18]]);
    });

    it('⭐ 지시서 둘의 대차를 섞어 스캔해도 번호는 스캔 순서대로고, 출고마다 자기 대차의 LOT · 원장 거래만 갖는다', async () => {
      const [a, b] = [await orderOf(LOAD * 2), await orderOf(LOAD)];
      for (const [order, qty] of [[a, LOAD / 2], [a, LOAD / 2], [a, LOAD], [b, LOAD]] as const) await pick(order, await fx.stock(mat, 'X', qty), qty);
      // LOT 이 둘 실린 대차가 먼저다 — 원장 줄을 줄 번호로만 읽으면 다음 대차의 줄과 섞인다.
      const scanned = [await cartOf(a, 1), await cartOf(b, 1), await cartOf(a, 2)];
      const { body } = await issue(scanned.map((cart) => Number(cart.picking_cart_id)));

      const numbers = (body.items as { goodsIssueNo: string }[]).map((item) => item.goodsIssueNo);
      expect(numbers).toEqual([...numbers].sort());
      for (const [index, cart] of scanned.entries()) {
        const { goodsIssueId } = body.items[index] as { goodsIssueId: number };
        const made = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId }, include: { goods_issue_line: { orderBy: { line_no: 'asc' } } } });
        expect(made).toMatchObject({ goods_issue_no: numbers[index], source_document_id: cart.picking_order_id, status_code: 'POSTED', in_transit: true });
        expect(made.goods_issue_line.map((line) => [line.line_no, line.lot_id, line.issue_qty.toNumber()]))
          .toEqual(cart.picking_cart_lot.map((lot, at) => [at + 1, lot.lot_id, lot.qty.toNumber()]));
        const posted = await prisma.inventory_transaction.findFirstOrThrow({ where: { transaction_no: numbers[index] }, include: { inventory_transaction_line: { orderBy: { line_no: 'asc' } } } });
        expect(posted.source_document_id).toBe(made.goods_issue_id);
        expect(posted.inventory_transaction_line.map((line) => [line.inventory_transaction_line_id, line.lot_id, line.qty.toNumber()]))
          .toEqual(made.goods_issue_line.map((line) => [line.inventory_transaction_line_id, line.lot_id, line.issue_qty.toNumber()]));
        expect(await prisma.audit_event.count({ where: { target_type_code: 'GOODS_ISSUE', target_id: made.goods_issue_id, event_type_code: 'CREATE' } })).toBe(1);
      }
      const orders = await prisma.picking_order.findMany({ where: { picking_order_id: { in: [a, b] } }, select: { status_code: true } });
      expect(orders.map((row) => row.status_code)).toEqual(['POSTED', 'POSTED']);
    });

    it('같은 요청을 두 번 보내도 한 번만 나간다', async () => {
      const order = await loadedOrder();
      const key = randomUUID();
      const sent = { pickingCartIds: [await idOf(order, 1)], ...moments(), issuedAt: new Date().toISOString() };
      const replies = [await send('picking-carts:issue', sent).set('Idempotency-Key', key), await send('picking-carts:issue', sent).set('Idempotency-Key', key)];
      expect(replies.map((reply) => [reply.status, reply.body.items[0].goodsIssueId])).toEqual([[200, replies[0].body.items[0].goodsIssueId], [200, replies[0].body.items[0].goodsIssueId]]);
      expect(await issuesOf(order)).toBe(1);
      expect((await issue([await idOf(order, 1)], 409)).body).toMatchObject({ code: 'STATE_LOCKED', message: '이미 출고한 대차입니다.' });
    });

    it('보류된 LOT 이 실린 대차가 있으면 같이 스캔한 대차도 나가지 않는다', async () => {
      const [order, held] = [await loadedOrder(), await loadedOrder()];
      const [lotId] = await lotIdsOf(held, 1);
      await prisma.lot_hold.create({ data: { lot_id: lotId, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });
      await issue([await idOf(order, 1), await idOf(held, 1)], 400);
      expect([await issuesOf(order), await issuesOf(held)]).toEqual([0, 0]);
      expect((await get(order, 1)).body).toMatchObject({ statusCode: 'READY' });
    });

    it('같은 대차를 두 번 스캔하거나 없는 대차 · 다른 공장 대차를 보내면 거절한다', async () => {
      const order = await loadedOrder();
      const id = await idOf(order, 1);
      expect((await issue([id, id], 400)).body.errors[0].message).toBe('같은 대차를 두 번 스캔했습니다.');
      expect((await issue([id, 999_999_999], 400)).body.errors[0].message).toBe('없는 대차입니다.');
      const plant = await fx.plant(`G${seq}`);
      const own = pda;
      pda = await terminalToken(`G${seq}`, (await fx.warehouse(plant, `GW${seq}`)).warehouseId, 'MOBILE', plant);
      const worker = await prisma.worker.create({ data: { worker_no: `${WORKER_NO}-G`, worker_name: '다른 공장 작업자', business_unit_id: fx.ids.unit, plant_id: plant, status_code: 'EMPLOYED' } });
      const { status } = await send('picking-carts:issue', { pickingCartIds: [id], ...moments(), issuedAt: new Date().toISOString() }).set('X-Worker-No', worker.worker_no);
      pda = own;
      expect(status).toBe(401);
      expect(await issuesOf(order)).toBe(0);
    });

    it('대차에 실은 LOT 은 LOT 라벨로 따로 출고하지 못하고, 피킹 상세가 실린 대차를 알려 준다', async () => {
      const order = await loadedOrder();
      const cart = await cartOf(order, 1);
      const [loaded] = cart.picking_cart_lot;
      const line = await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: loaded.picking_line_id } });
      const { status, body } = await send('goods-issues', {
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(order), sourceWarehouseId: Number(mat.warehouseId),
        issuedAt: new Date().toISOString(), postImmediately: true, ...moments(),
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(loaded.lot_id), issueQty: LOAD, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      });
      expect([status, body.errors[0].message]).toEqual([400, '대차에 실은 자재입니다. 대차 라벨을 스캔해 출고하세요.']);

      const detail = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${order}`).set('Authorization', `Bearer ${pda}`).expect(200);
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders/{pickingOrderId}');
      expect(validate(detail.body) ? [] : validate.errors).toEqual([]);
      expect(detail.body.lines[0].pickedLots).toEqual([expect.objectContaining({
        lotId: Number(loaded.lot_id),
        cart: { pickingCartId: Number(cart.picking_cart_id), cartNo: 1, qty: LOAD, cartLoadQty: LOAD, closed: false, printable: true, labelPrinted: false },
      })]);
    });
  });

  describe('출고 취소', () => {
    it('피킹과 대차가 그대로 남아, 붙여 둔 라벨로 다시 출고한다', async () => {
      const order = await loadedOrder();
      await print(order, 1);
      const id = await idOf(order, 1);
      const { body: first } = await issue([id]);
      await cancel(first.items[0].goodsIssueId);

      expect(await stateOf(order)).toEqual({ picked: LOAD, held: LOAD, issued: 0, order: 'REGISTERED', request: 'REGISTERED' });
      expect((await get(order, 1)).body).toMatchObject({ statusCode: 'READY', goodsIssueId: null, qty: LOAD, printable: true, labelIssue: { issueCount: 1 } });
      expect(await carts(order)).toHaveLength(1);

      const { body: second } = await issue([id]);
      expect(second.items[0].goodsIssueId).not.toBe(first.items[0].goodsIssueId);
      expect(await stateOf(order)).toEqual({ picked: LOAD, held: 0, issued: LOAD, order: 'POSTED', request: 'POSTED' });
    });

    it('⭐ 창고 POP 도 자기 창고 대차를 출고하고, 취소한 뒤 같은 라벨로 다시 출고한다 — 다른 창고 대차가 섞이거나 창고 없는 POP 이면 한 대도 나가지 않는다', async () => {
      const order = await loadedOrder();
      const id = await idOf(order, 1);
      const own = mat;
      mat = await fx.warehouse(fx.ids.p1, `MATB${seq}`);
      const elsewhere = await loadedOrder();
      mat = own;
      pda = pop;
      expect((await issue([id, await idOf(elsewhere, 1)], 401)).body.errors[0].message).toBe('지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.');
      pda = await terminalToken(`N${seq}`, null, 'POP');
      await issue([id], 401);
      expect([await issuesOf(order), await issuesOf(elsewhere)]).toEqual([0, 0]);

      pda = pop;
      const { body } = await issue([id]);
      await cancel(body.items[0].goodsIssueId);
      await issue([id]);
      expect(await stateOf(order)).toEqual({ picked: LOAD, held: 0, issued: LOAD, order: 'POSTED', request: 'POSTED' });
    });

    it('취소한 뒤에 자재를 뺄 수 있다', async () => {
      const order = await loadedOrder();
      const { body } = await issue([await idOf(order, 1)]);
      await cancel(body.items[0].goodsIssueId);
      await unpick(order, await lotIdsOf(order, 1));
      expect(await stateOf(order)).toMatchObject({ picked: 0, held: 0 });
    });

    it('출고 요청이 닫힌 뒤에 취소하면 피킹을 풀고 대차 라벨을 못 쓰게 한다', async () => {
      const order = await loadedOrder();
      const { body } = await issue([await idOf(order, 1)]);
      const { source_document_id: requestId } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
      await prisma.material_issue_request.update({ where: { material_issue_request_id: requestId }, data: { closed_at: new Date() } });
      await cancel(body.items[0].goodsIssueId);

      expect(await carts(order)).toEqual([{ no: 1, load: LOAD, lots: [], voided: 'REQUEST_CLOSED' }]);
      expect(await stateOf(order)).toMatchObject({ picked: 0, held: 0, issued: 0 });
    });
  });

  describe('나눠 출고할 때 다른 PDA 의 스캔(사용자 승인 2027-01-01)', () => {
    interface Scans { lots: { pickingLineId: number; lotId: number }[]; pickingCartIds: number[] }
    const NONE: Scans = { lots: [], pickingCartIds: [] };

    const save = (order: bigint, scans: Scans, token = pda, status = 204) =>
      request(app.getHttpServer()).put(`/api/logistics/picking-orders/${order}/my-issue-scans`)
        .set('Authorization', `Bearer ${token}`).set('X-Worker-No', WORKER_NO).send(scans).expect(status);

    /** 상세에서 센 라벨 수 — 목록의 [waitingLabelCount, scannedLabelCount] 가 늘 이 값이어야 한다. */
    function labelsOf(body: { issueScans: Scans[]; lines: { pickedLots: { qty: number; issuedQty: number; cart: { pickingCartId: number } | null }[] }[] }): number[] {
      const waiting = body.lines.flatMap((line) => line.pickedLots).filter((lot) => lot.qty > lot.issuedQty);
      const carts = new Set(waiting.flatMap((lot) => lot.cart?.pickingCartId ?? []));
      const scanned = new Set(body.issueScans.flatMap((scan) => [
        ...scan.lots.map((lot) => `${lot.pickingLineId}|${lot.lotId}`), ...scan.pickingCartIds.map((id) => `cart ${id}`),
      ]));
      return [waiting.filter((lot) => lot.cart === null).length + carts.size, scanned.size];
    }
    async function listedLabels(order: bigint): Promise<number[]> {
      const { body } = await request(app.getHttpServer()).get('/api/logistics/picking-orders').query({ size: 200 }).set('Authorization', `Bearer ${pda}`).expect(200);
      const row = (body.items as { pickingOrderId: number; waitingLabelCount: number; scannedLabelCount: number }[]).find((each) => each.pickingOrderId === Number(order));
      return [row?.waitingLabelCount ?? -1, row?.scannedLabelCount ?? -1];
    }

    /** 다른 PDA 가 여는 상세의 스캔 — 저장한 단말 순서. */
    async function seen(order: bigint, token = pda): Promise<Scans[]> {
      const { body } = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${order}`).set('Authorization', `Bearer ${token}`).expect(200);
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders/{pickingOrderId}');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      expect(await listedLabels(order)).toEqual(labelsOf(body));
      return (body.issueScans as (Scans & { workerNo: string })[]).map(({ workerNo, lots, pickingCartIds }) => {
        expect(workerNo).toBe(WORKER_NO);
        return { lots, pickingCartIds };
      });
    }

    /** 대차로 나르지 않는 자재를 `qtys` 만큼씩 집는다 — 집을 때마다 소포장 하나. */
    async function bagged(...qtys: number[]) {
      const order = await orderOf(qtys.reduce((sum, qty) => sum + qty, 0), 'Y');
      for (const qty of qtys) await pick(order, await fx.stock(mat, 'Y', 50), qty);
      const lines = await prisma.picking_line.findMany({ where: { picking_order_id: order }, orderBy: { picking_line_id: 'asc' } });
      const bags = await prisma.lot.findMany({ where: { source_type_code: 'PICKING_SPLIT', source_id: { in: lines.map((line) => line.picking_line_id) } }, orderBy: { lot_id: 'asc' } });
      expect(bags).toHaveLength(qtys.length);
      return { order, lines, lots: bags.map((bag) => ({ pickingLineId: Number(bag.source_id), lotId: Number(bag.lot_id) })) };
    }

    async function issueBag({ order, lines }: Awaited<ReturnType<typeof bagged>>, bag: Scans['lots'][number], qty: number, token = pda) {
      const line = lines.find((each) => Number(each.picking_line_id) === bag.pickingLineId);
      if (line === undefined) throw new Error('없는 줄');
      const { version_no: version } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
      return request(app.getHttpServer()).post('/api/logistics/goods-issues')
        .set('Authorization', `Bearer ${token}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID()).set('If-Match', `"${version}"`).send({
          issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(order), sourceWarehouseId: Number(mat.warehouseId),
          issuedAt: new Date().toISOString(), postImmediately: true, ...moments(),
          lines: [{ pickingLineId: bag.pickingLineId, itemId: Number(line.item_id), lotId: bag.lotId, issueQty: qty, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
        }).expect(201);
    }

    it('PDA 마다 따로 보이고, 다시 저장하면 덮어쓰고, 비우면 사라진다 — 지시서 버전은 그대로다', async () => {
      const { order, lots: [first, second] } = await bagged(5, 7);
      const other = await terminalToken(`O${seq}`, mat.warehouseId);
      const { version_no: version } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });

      await save(order, { lots: [first], pickingCartIds: [] });
      await save(order, { lots: [second], pickingCartIds: [] }, other);
      expect(await seen(order, other)).toEqual([{ lots: [first], pickingCartIds: [] }, { lots: [second], pickingCartIds: [] }]);

      await save(order, { lots: [first, second], pickingCartIds: [] });
      await save(order, NONE, other);
      expect(await seen(order, other)).toEqual([{ lots: [first, second], pickingCartIds: [] }]);
      expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } })).version_no).toBe(version);
      await save(order, NONE, pop, 401);
    });

    it('다른 PDA 가 스캔한 소포장도 출고할 수 있고, 나간 소포장과 이 지시서에 없는 번호는 빠진다', async () => {
      const made = await bagged(5, 7);
      const { order, lots: [first, second] } = made;
      const other = await terminalToken(`O${seq}`, mat.warehouseId);
      await save(order, { lots: [first, second, { pickingLineId: first.pickingLineId, lotId: 999_999_999 }], pickingCartIds: [999_999_999] });

      await issueBag(made, first, 5, other);
      expect(await seen(order)).toEqual([{ lots: [second], pickingCartIds: [] }]);
      await issueBag(made, second, 7, other);
      expect(await seen(order)).toEqual([]);
    });

    it('대차는 대차 번호로만 보이고, 출고하거나 내리면 빠진다', async () => {
      const order = await orderOf(36);
      for (let times = 0; times < 2; times += 1) await pick(order, await fx.stock(mat, 'X', LOAD), LOAD);
      const [one, two] = [await idOf(order, 1), await idOf(order, 2)];
      const [loaded] = await lotIdsOf(order, 2);
      const { picking_line_id: lineId } = await prisma.picking_cart_lot.findFirstOrThrow({ where: { lot_id: loaded } });
      await save(order, { lots: [{ pickingLineId: Number(lineId), lotId: Number(loaded) }], pickingCartIds: [one, two] });
      expect(await seen(order)).toEqual([{ lots: [], pickingCartIds: [one, two] }]);

      await issue([one]);
      expect(await seen(order)).toEqual([{ lots: [], pickingCartIds: [two] }]);
      await unpick(order, [loaded]);
      expect(await seen(order)).toEqual([]);
    });

    it('목록은 라벨 수로 센다 — 대차 한 대가 하나, 두 PDA 가 스캔한 같은 라벨은 한 번, 취소한 지시서는 0', async () => {
      const order = await orderOf(36);
      for (const qty of [10, 8, 18]) await pick(order, await fx.stock(mat, 'X', qty), qty);
      const [one, two] = [await idOf(order, 1), await idOf(order, 2)];
      const other = await terminalToken(`O${seq}`, mat.warehouseId);
      expect(await lotIdsOf(order, 1)).toHaveLength(2);
      expect(await listedLabels(order)).toEqual([2, 0]);
      await save(order, { lots: [], pickingCartIds: [one] });
      await save(order, { lots: [], pickingCartIds: [one] }, other);
      expect(await listedLabels(order)).toEqual([2, 1]);
      await save(order, { lots: [], pickingCartIds: [one, two] }, other);
      expect(await listedLabels(order)).toEqual([2, 2]);

      const bags = await bagged(5, 7);
      const third = await terminalToken(`O${seq}`, mat.warehouseId);
      await save(bags.order, { lots: [bags.lots[0]], pickingCartIds: [] });
      await save(bags.order, { lots: bags.lots, pickingCartIds: [] }, third);
      expect(await listedLabels(bags.order)).toEqual([2, 2]);
      await prisma.picking_order.update({ where: { picking_order_id: bags.order }, data: { status_code: 'CANCELLED' } });
      expect(await listedLabels(bags.order)).toEqual([0, 0]);
    });

    it('마지막 저장 뒤 10분이 지나면 안 보인다', async () => {
      const { order, lots } = await bagged(5);
      const age = (minutes: number) => prisma.picking_issue_scan.updateMany({
        where: { picking_order_id: order }, data: { updated_at: new Date(Date.now() - minutes * 60_000) },
      });
      await save(order, { lots, pickingCartIds: [] });
      await age(9);
      expect(await seen(order)).toHaveLength(1);
      await age(11);
      expect(await seen(order)).toEqual([]);
    });

    it('소포장 2,000개를 한 번에 저장한다', async () => {
      const { order, lots: [bag] } = await bagged(5);
      const many = Array.from({ length: 1_999 }, (_, index) => ({ pickingLineId: 900_000_000 + index, lotId: 900_000_000 + index }));
      await save(order, { lots: [...many, bag], pickingCartIds: [] });
      expect(await seen(order)).toEqual([{ lots: [bag], pickingCartIds: [] }]);
      await save(order, { lots: [...many, bag, bag], pickingCartIds: [] }, pda, 400);
    });
  });

  const cancel = (goodsIssueId: number) => send(`goods-issues/${goodsIssueId}:cancel`, { cancelReason: '잘못 보냄' }).expect(200);

  /** 집은 양 · 잔액에 잡힌 양 · 요청의 나간 양과 지시서 · 요청 상태. */
  async function stateOf(order: bigint) {
    const row = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order }, include: { picking_line: true } });
    const requested = await prisma.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: row.source_document_id }, include: { material_issue_request_line: true },
    });
    const { _sum: stock } = await prisma.inventory_balance.aggregate({ where: { warehouse_id: mat.warehouseId }, _sum: { picked_qty: true } });
    return {
      picked: row.picking_line.reduce((sum, line) => sum + line.picked_qty.toNumber(), 0), held: stock.picked_qty?.toNumber(),
      issued: requested.material_issue_request_line[0].issued_qty.toNumber(), order: row.status_code, request: requested.status_code,
    };
  }

  /** 대차 한 대를 가득 채운 지시서. */
  async function loadedOrder(): Promise<bigint> {
    const order = await orderOf(LOAD);
    await pick(order, await fx.stock(mat, 'X', 50), LOAD);
    return order;
  }

  const idOf = async (order: bigint, no: number) => Number((await cartOf(order, no)).picking_cart_id);

  const issue = (pickingCartIds: number[], status = 200) =>
    send('picking-carts:issue', { pickingCartIds, ...moments(), issuedAt: new Date().toISOString() }).expect(status);

  /** 원래 LOT 마다 [자재 창고 보유, 집힘, 피킹 줄의 집은 양] — 나눈 LOT 까지 더한다. */
  const pickedOf = (lotIds: bigint[]) => Promise.all(lotIds.map(async (id) => {
    const family = { OR: [{ lot_id: id }, { parent_lot_id: id }] };
    const { _sum } = await prisma.inventory_balance.aggregate({ where: { lot: family, warehouse_id: mat.warehouseId, inventory_status_code: { not: 'IN_TRANSIT' } }, _sum: { on_hand_qty: true, picked_qty: true } });
    const line = await prisma.picking_line.aggregate({ where: { lot_id: id }, _sum: { picked_qty: true } });
    return [_sum.on_hand_qty, _sum.picked_qty, line._sum.picked_qty].map(Number);
  }));

  const issuesOf = (order: bigint) => prisma.goods_issue.count({ where: { source_document_type_code: 'PICKING_ORDER', source_document_id: order } });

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

  const close = async (order: bigint, no: number, status = 200) => send(`picking-carts/${(await cartOf(order, no)).picking_cart_id}:close`, moments()).expect(status);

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

  /** 집고, 번호가 바뀐 대차를 준다. */
  async function pick(order: bigint, lotId: bigint, qty: number): Promise<object[]> {
    const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
    const { body } = await send(`picking-orders/${order}:pick-item`, { ...moments(), lotNo, qty }).expect(200);
    return body.changedCarts;
  }

  async function unpick(order: bigint, lotIds: bigint[]): Promise<void> {
    const { picking_line_id: lineId } = await prisma.picking_cart_lot.findFirstOrThrow({ where: { lot_id: lotIds[0], picking_cart: { picking_order_id: order, voided_at: null } } });
    await send(`picking-orders/${order}/lines/${lineId}:unpick-lots`, { ...moments(), lotIds: lotIds.map(Number) }).expect(200);
  }

  async function terminalToken(code: string, warehouseId: bigint | null, type = 'MOBILE', plantId = fx.ids.p1): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId),
    });
  }
});
