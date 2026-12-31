/**
 * 품목 단위 피킹(사용자 결정 2026-12-26) — 지시서에는 품목과 남은 수량만 있고, PDA 가 LOT 을 찍을 때 피킹 줄이 생긴다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { contractValidator } from './support/wip-lot-fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `PIL${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const DAY = '2026-12-26';

describe('품목 단위 피킹 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let pda: string;
  let prod: Place;
  let mat: Place;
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
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
  });

  // 시험마다 새 창고 짝 — 앞 시험의 재고와 요청이 섞이지 않는다.
  beforeEach(async () => {
    seq += 1;
    prod = await fx.warehouse(fx.ids.p1, `PROD${seq}`);
    mat = await fx.warehouse(fx.ids.p1, `MAT${seq}`);
    await fx.department(`D${seq}`, [prod.warehouseId]);
    pda = await terminalToken(`T${seq}`, mat.warehouseId);
  });

  afterAll(async () => {
    await prisma.document_cancellation.deleteMany({ where: { worker: { worker_no: WORKER_NO } } });
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  it('수량을 비우면 남은 수량과 LOT 재고 중 작은 쪽을 집고, 다 집으면 더 집을 수 없다', async () => {
    const small = await fx.stock(mat, 'X', 30);
    const large = await fx.stock(mat, 'X', 200);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);

    const first = await pick(order, small, 200);
    expect(first.body.pickingOrder).toMatchObject({ itemLevel: true, wholeLot: false });
    expect(first.body.items).toEqual([expect.objectContaining({ requestedQty: 100, pickedQty: 30, remainingQty: 70 })]);
    expect(first.body.lines).toEqual([expect.objectContaining({ lotId: Number(small), plannedQty: 30, pickedQty: 30, recommended: false })]);
    const validate = responseContract();
    expect(validate(first.body) ? [] : validate.errors).toEqual([]);

    const second = await pick(order, large, 200);
    expect(second.body.lines.map((line: { pickedQty: number }) => line.pickedQty)).toEqual([30, 70]);
    expect(await balance(large)).toEqual({ onHand: 130, picked: 0, available: 130 });

    const refused = await pick(order, large, 409);
    expect(refused.body).toMatchObject({ code: 'NO_REMAINING_NEED' });
    expect(await prisma.audit_event.count({ where: { target_type_code: 'PICKING_LINE', event_type_code: 'PICK', target_id: { in: second.body.lines.map((line: { pickingLineId: number }) => BigInt(line.pickingLineId)) } } })).toBe(2);
  });

  it('같은 LOT 을 나눠 집으면 한 줄의 집은 양이 늘고, 남은 수량이나 재고를 넘으면 집지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);

    await pick(order, lot, 200, { qty: 20 });
    const again = await pick(order, lot, 200, { qty: 15 });
    expect(again.body.lines).toEqual([expect.objectContaining({ plannedQty: 35, pickedQty: 35 })]);

    const overStock = await pick(order, lot, 400, { qty: 40 });
    expect(overStock.body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'NEGATIVE_BALANCE' })]);
    const overNeed = await pick(order, lot, 400, { qty: 66 });
    expect(overNeed.body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'RANGE', message: '남은 수량(65)보다 많이 집을 수 없습니다.' })]);
    expect(await balance(lot)).toMatchObject({ onHand: 25, picked: 0 });
    expect((await linesOf(order)).map((line) => [line.planned_qty.toNumber(), line.picked_qty.toNumber()])).toEqual([[35, 35]]);
  });

  it('⭐ 저장이 실패하면 집은 양이 그대로이고, 같은 키로 다시 보내면 한 번만 집는다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);
    const key = randomUUID();
    const body = { ...moments(), lotNo: await lotNo(lot), qty: 20 };

    await expectOnceAfterFailure(prisma, () => send(`picking-orders/${order}:pick-item`, body).set('Idempotency-Key', key), 200, () => balance(lot));

    expect(await balance(lot)).toMatchObject({ onHand: 40, picked: 0 });
  });

  it('재고 없이 낸 지시서에서 나중에 들어온 LOT 을 집는다', async () => {
    const order = await itemLevelOrder([{ item: 'Y', qty: 10 }]);
    expect((await detailOf(order)).items[0]).toMatchObject({ noLotLeft: true, noStockQty: 10 });
    const lot = await fx.stock(mat, 'Y', 10);
    expect((await detailOf(order)).items[0]).toMatchObject({ noLotLeft: false, noStockQty: 0 });

    const response = await pick(order, lot, 200);

    expect(response.body.items).toEqual([expect.objectContaining({ pickedQty: 10, remainingQty: 0 })]);
  });

  it('필요 없는 자재 · 다른 창고 · 보류 · 없는 LOT 은 거절한다', async () => {
    const order = await itemLevelOrder([{ item: 'X', qty: 10 }]);
    const [wrong, elsewhere, held] = [await fx.stock(mat, 'Z', 5), await fx.stock(prod, 'X', 5), await fx.stock(mat, 'X', 5)];
    await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });

    expect((await pick(order, wrong, 409)).body).toMatchObject({ code: 'ITEM_NOT_REQUIRED' });
    expect((await pick(order, elsewhere, 409)).body).toMatchObject({ code: 'NOT_IN_WAREHOUSE', meta: { whereCode: 'OTHER_WAREHOUSE' } });
    expect((await pick(order, held, 409)).body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'HELD' } });
    expect((await post(`${order}:pick-item`, { lotNo: 'NO-SUCH-LOT' }).expect(400)).body.errors).toEqual([expect.objectContaining({ field: 'lotNo', code: 'INVALID' })]);
    expect(await linesOf(order)).toEqual([]);
    await prisma.lot_hold.deleteMany({ where: { lot_id: held } });
  });

  it('LOT 이 여러 위치에 있으면 위치를 골라 집는다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const other = await prisma.location.create({
      data: { warehouse_id: mat.warehouseId, location_code: `${PREFIX}-MAT${seq}-02`, location_name: '둘째', location_type_code: 'DEFAULT' },
    });
    const { inventory_balance_id: _id, available_qty: _available, ...copy } = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lot } });
    await prisma.inventory_balance.create({ data: { ...copy, location_id: other.location_id, on_hand_qty: 8 } });
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);

    const asked = await pick(order, lot, 409);
    expect(asked.body.code).toBe('LOT_LOCATION_REQUIRED');
    expect(asked.body.meta.locations.map((row: { qty: number }) => row.qty)).toEqual([30, 8]);

    const response = await pick(order, lot, 200, { locationId: Number(other.location_id) });
    expect(response.body.lines).toEqual([expect.objectContaining({ locationId: Number(other.location_id), pickedQty: 8 })]);
    expect((await pick(order, lot, 400, { locationId: Number(prod.locationId) })).body.errors).toEqual([expect.objectContaining({ field: 'locationId' })]);
  });

  it('잘못 집은 LOT 을 빼면 남은 수량이 돌아오고, 줄은 상세에서 사라진다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);
    const [line] = (await pick(order, lot, 200)).body.lines;

    const [body, key] = [{ ...moments(), lotIds: [line.pickedLots[0].lotId] }, randomUUID()];
    const unpicked = await expectOnceAfterFailure(
      prisma, () => post(`${order}/lines/${line.pickingLineId}:unpick-lots`, body).set('Idempotency-Key', key), 200, () => balance(lot),
    );

    expect(unpicked.body).toMatchObject({ pickingLineId: line.pickingLineId, pickedQty: 0 });
    const detail = await detailOf(order);
    expect(detail.lines).toEqual([]);
    expect(detail.items).toEqual([expect.objectContaining({ remainingQty: 20 })]);
    expect(await balance(lot)).toEqual({ onHand: 50, picked: 0, available: 50 });
    expect((await pick(order, lot, 200)).body.lines).toEqual([expect.objectContaining({ pickingLineId: line.pickingLineId, plannedQty: 20, pickedQty: 20 })]);
  });

  it('대차 적재 수량이 있는 자재는 소포장이 있어도 대차마다 나누어 집고, 다시 찍으면 덜 찬 대차부터 채운다', async () => {
    await prisma.item.update({ where: { item_id: fx.items.W }, data: { default_production_lot_size: 100, default_lot_storage_uom_id: fx.ids.uom, default_package_uom_id: fx.ids.uom, default_package_count: 10, cart_load_qty: 24 } });
    const lot = await fx.stock(mat, 'W', 100);
    const order = await itemLevelOrder([{ item: 'W', qty: 50 }]);

    await pick(order, lot, 200, { qty: 20 });
    const [line] = (await pick(order, lot, 200)).body.lines;

    expect(line).toMatchObject({ plannedQty: 50, pickedQty: 50, lotId: Number(lot) });
    expect(line.pickedLots.map((bag: { qty: number }) => bag.qty)).toEqual([20, 4, 24, 2]);
    expect(await balance(lot)).toEqual({ onHand: 50, picked: 0, available: 50 });
  });

  it('줄 피킹 지시서에는 쓸 수 없고, 품목 단위 지시서는 줄로 집을 수 없다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    expect((await pick(await byLineOrder(lot, 10), lot, 409)).body).toMatchObject({ code: 'STATE_LOCKED' });

    const order = await itemLevelOrder([{ item: 'X', qty: 10 }]);
    const [line] = (await pick(order, lot, 200, { qty: 3 })).body.lines;
    expect((await post(`${order}/lines/${line.pickingLineId}:pick`, { pickedQty: 3 }).expect(409)).body).toMatchObject({ code: 'STATE_LOCKED' });
  });

  it('동시에 집어도 요청 수량을 넘지 않는다', async () => {
    const lots = [await fx.stock(mat, 'X', 10), await fx.stock(mat, 'X', 10)];
    const order = await itemLevelOrder([{ item: 'X', qty: 15 }]);

    await Promise.all(lots.map((lot) => pick(order, lot, 200)));

    expect((await linesOf(order)).map((line) => line.picked_qty.toNumber()).sort((a, b) => a - b)).toEqual([5, 10]);
  });

  it('30개만 출고하면 지시서가 열려 있고, 100개가 다 나가면 요청과 함께 닫힌다', async () => {
    const first = await fx.stock(mat, 'X', 30);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);
    await issue((await pick(order, first, 200)).body);
    expect(await statusOf(order)).toEqual(['REGISTERED', 'REGISTERED']);

    const later = await fx.stock(mat, 'X', 200);
    await issue((await pick(order, later, 200)).body);

    expect(await statusOf(order)).toEqual(['POSTED', 'POSTED']);
    expect((await pick(order, later, 409)).body).toMatchObject({ code: 'STATE_LOCKED' });
  });

  it('⭐ 출고를 취소해도 피킹은 그대로라, 같은 소포장을 바로 다시 출고한다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);
    const picked = (await pick(order, lot, 200)).body;
    const bag = BigInt(picked.lines[0].pickedLots[0].lotId);
    const issued = (await issue(picked)).goodsIssue;
    expect(await statusOf(order)).toEqual(['POSTED', 'POSTED']);

    await cancel(issued);

    expect(await statusOf(order)).toEqual(['REGISTERED', 'REGISTERED']);
    const detail = await detailOf(order);
    expect(detail.lines).toEqual([expect.objectContaining({ pickingLineId: picked.lines[0].pickingLineId, plannedQty: 20, pickedQty: 20, pickedLots: picked.lines[0].pickedLots })]);
    expect(detail.items).toEqual([expect.objectContaining({ pickedQty: 20, remainingQty: 0 })]);
    expect(await balance(bag)).toEqual({ onHand: 20, picked: 20, available: 0 });

    await issue(detail);
    expect(await statusOf(order)).toEqual(['POSTED', 'POSTED']);
    expect(await balance(bag)).toEqual({ onHand: 0, picked: 0, available: 0 });
  });

  it('⭐ 창고 POP 도 소포장을 출고하고 취소한 뒤 바로 다시 출고하며, 단말과 작업자가 남는다 — 다른 창고나 창고 없는 POP 은 출고하지 못한다', async () => {
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);
    const picked = (await pick(order, await fx.stock(mat, 'X', 50), 200)).body;
    for (const [code, warehouseId] of [['PO', prod.warehouseId], ['PN', null]] as const) {
      pda = await terminalToken(`${code}${seq}`, warehouseId, 'POP');
      expect((await issue(picked, 401)).errors).toEqual([expect.objectContaining({ message: '지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.' })]);
    }
    expect(await statusOf(order)).toEqual(['REGISTERED', 'REGISTERED']);

    pda = await terminalToken(`P${seq}`, mat.warehouseId, 'POP');
    const issued = (await issue(picked)).goodsIssue;
    await cancel(issued);
    await issue(await detailOf(order));

    expect(await statusOf(order)).toEqual(['POSTED', 'POSTED']);
    const { terminal_id } = await prisma.terminal.findFirstOrThrow({ where: { terminal_code: `${PREFIX}-P${seq}` } });
    const audit = await prisma.audit_event.findMany({ where: { target_type_code: 'GOODS_ISSUE', target_id: BigInt(issued.goodsIssueId) }, orderBy: { audit_event_id: 'asc' } });
    expect(audit).toMatchObject(['CREATE', 'CANCEL'].map((event_type_code) => ({ event_type_code, terminal_id, after_value: { workerNo: WORKER_NO } })));
  });

  it('나눠 출고한 것 중 하나만 취소하면 그 소포장만 다시 낼 수 있다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const order = await itemLevelOrder([{ item: 'X', qty: 35 }]);
    const first = (await issue((await pick(order, lot, 200, { qty: 20 })).body)).goodsIssue;
    await issue((await pick(order, lot, 200, { qty: 15 })).body);
    const lots = async () => (await detailOf(order)).lines.map((line: { pickedLots: { qty: number; issuedQty: number }[] }) => line.pickedLots.map((one) => [one.qty, one.issuedQty]));

    await cancel(first);

    expect(await lots()).toEqual([[[20, 0], [15, 15]]]);
    await issue(await detailOf(order));
    expect([await lots(), await statusOf(order)]).toEqual([[[[20, 20], [15, 15]]], ['POSTED', 'POSTED']]);
  });

  it('출고를 취소한 뒤 소포장을 빼면 남은 수량이 돌아와 다른 LOT 을 집는다', async () => {
    const [wrong, right] = [await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 50)];
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);
    const picked = (await pick(order, wrong, 200)).body;
    await cancel((await issue(picked)).goodsIssue);

    const [line] = picked.lines;
    await post(`${order}/lines/${line.pickingLineId}:unpick-lots`, { lotIds: [line.pickedLots[0].lotId] }).expect(200);

    expect(await balance(wrong)).toEqual({ onHand: 50, picked: 0, available: 50 });
    expect((await pick(order, right, 200)).body.items).toEqual([expect.objectContaining({ pickedQty: 20, remainingQty: 0 })]);
  });

  it('W/O 마감으로 요청이 닫히면 더 집지 못하고, 집은 것을 출고하면 지시서가 닫힌다', async () => {
    const [kept, back] = [await fx.stock(mat, 'X', 10), await fx.stock(mat, 'X', 10)];
    const order = await itemLevelOrder([{ item: 'X', qty: 50 }]);
    const [undone] = (await pick(order, back, 200)).body.lines;
    await post(`${order}/lines/${undone.pickingLineId}:unpick-lots`, { lotIds: [Number(back)] }).expect(200);
    const picked = await pick(order, kept, 200);
    await prisma.material_issue_request.update({ where: { material_issue_request_id: await requestOf(order) }, data: { closed_at: new Date(), close_reason_code: 'WO_CLOSED' } });

    expect((await pick(order, back, 409)).body).toMatchObject({ code: 'STATE_LOCKED' });
    await issue(picked.body);

    expect(await statusOf(order)).toEqual(['POSTED', 'REGISTERED']);
  });

  it('재고가 모자라면 긴급 → 도착 기한 순으로 나눠 보이되, 뒤 순서도 LOT 을 찍으면 집는다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const late = await itemLevelOrder([{ item: 'X', qty: 30 }], { required_at: new Date('2026-12-30T00:00:00Z') });
    const soon = await itemLevelOrder([{ item: 'X', qty: 30 }], { required_at: new Date('2026-12-28T00:00:00Z') });
    const urgent = await itemLevelOrder([{ item: 'X', qty: 30 }], { required_at: new Date('2026-12-31T00:00:00Z'), is_urgent: true });

    const shown = await Promise.all([urgent, soon, late].map(detailOf));
    expect(shown.map((detail) => detail.items[0].noStockQty)).toEqual([0, 10, 30]);
    expect(shown.map((detail) => detail.items[0].locations.map((place: { qty: number }) => place.qty))).toEqual([[30], [20], []]);
    expect(shown.map((detail) => detail.items[0].noLotLeft)).toEqual([false, false, false]);
    expect(await listed()).toEqual([[urgent, true], [soon, true], [late, false]]);
    expect(await badge()).toBe(2);

    await pick(late, lot, 200);
    expect((await Promise.all([urgent, soon, late].map(detailOf))).map((detail) => detail.items[0].noStockQty)).toEqual([10, 30, 0]);
    expect(await listed()).toEqual([[urgent, true], [soon, false], [late, true]]);
  });

  it('줄 피킹 지시서는 LOT 을 이미 잡아 긴급보다 먼저 센다', async () => {
    const byLine = await byLineOrder(await fx.stock(mat, 'X', 50), 35);

    const urgent = await itemLevelOrder([{ item: 'X', qty: 50 }], { is_urgent: true });

    expect((await detailOf(urgent)).items[0]).toMatchObject({ remainingQty: 50, noStockQty: 35 });
    // 출고 요청 화면 — 재고 없음은 품목 단위 요청에만 보이고, LOT 을 잡은 요청은 모자라 보이지 않는다.
    expect(await requestLine(urgent)).toMatchObject({ noStockQty: 35, dynamicShortageQty: 35 });
    expect(await requestLine(byLine)).toMatchObject({ noStockQty: 0, dynamicShortageQty: 0 });
  });

  it('도로 뺀 LOT 은 잡아 두지 않는다 — 다른 지시서의 위치 안내가 그 LOT 을 쓴다', async () => {
    const [old, recent] = [await fx.stock(mat, 'X', 50), await fx.stock(mat, 'X', 35, '2026-11-01T00:00:00Z')];
    const order = await itemLevelOrder([{ item: 'X', qty: 50 }]);
    const [line] = (await pick(order, old, 200)).body.lines;
    await post(`${order}/lines/${line.pickingLineId}:unpick-lots`, { lotIds: [Number(old)] }).expect(200);

    await pick(order, recent, 200);

    // 남은 재고는 도로 뺀 LOT 50 뿐이다.
    const [item] = (await detailOf(await itemLevelOrder([{ item: 'X', qty: 35 }]))).items;
    expect(item.locations.map((place: { qty: number }) => place.qty)).toEqual([35]);
  });

  /** LOT 을 미리 배정한 줄 피킹 지시서 — 더는 만들지 않지만(사용자 결정 2026-12-28) 그 전에 낸 것이 열려 있다. */
  async function byLineOrder(lotId: bigint, qty: number): Promise<bigint> {
    const order = await itemLevelOrder([{ item: 'X', qty }]);
    await prisma.picking_order.update({ where: { picking_order_id: order }, data: { item_level: false } });
    const line = await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: await requestOf(order) } });
    await prisma.picking_line.create({
      data: {
        picking_order_id: order, line_no: 1, item_id: line.item_id, lot_id: lotId, location_id: mat.locationId, planned_qty: qty, picked_qty: 0,
        uom_id: line.uom_id, status_code: 'REGISTERED', recommended: false, material_issue_request_line_id: line.material_issue_request_line_id,
      },
    });
    return order;
  }

  /** 보충 요청과 그 품목 단위 지시서 — 지시서에는 줄이 없다. */
  async function itemLevelOrder(lines: { item: ItemKey; qty: number }[], due: { required_at?: Date; is_urgent?: boolean } = {}): Promise<bigint> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${++seq}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: mat.warehouseId, destination_location_id: prod.locationId, released_at: new Date(), ...due,
        material_issue_request_line: {
          create: lines.map((line, index) => ({ line_no: index + 1, item_id: fx.items[line.item], requested_qty: line.qty, uom_id: fx.ids.uom })),
        },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${seq}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: made.material_issue_request_id,
        warehouse_id: mat.warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    });
    return order.picking_order_id;
  }

  async function lotNo(lotId: bigint): Promise<string> {
    return (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { lot_no: true } })).lot_no;
  }

  function send(path: string, body: object): request.Test {
    return request(app.getHttpServer())
      .post(`/api/logistics/${path}`)
      .set('Authorization', `Bearer ${pda}`)
      .set('X-Worker-No', WORKER_NO)
      .set('Idempotency-Key', randomUUID())
      .send(body);
  }

  const moments = () => ({ businessDate: DAY, occurredAt: new Date().toISOString() });
  const post = (path: string, body: object): request.Test => send(`picking-orders/${path}`, { ...moments(), ...body });

  const pick = async (order: bigint, lotId: bigint, status: number, extra: { qty?: number; locationId?: number } = {}): Promise<request.Response> =>
    post(`${order}:pick-item`, { lotNo: await lotNo(lotId), ...extra }).expect(status);

  async function detailOf(order: bigint) {
    return (await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${order}`).set('Authorization', `Bearer ${pda}`).expect(200)).body;
  }

  /** PDA 목록 — [지시서, 집을 재고 있음]. */
  async function listed(): Promise<[bigint, boolean][]> {
    const res = await request(app.getHttpServer()).get('/api/logistics/picking-orders').query({ statusCode: 'REGISTERED', wholeLot: false })
      .set('Authorization', `Bearer ${pda}`).expect(200);
    return res.body.items.map((row: { pickingOrderId: number; stockAvailable: boolean }) => [BigInt(row.pickingOrderId), row.stockAvailable]);
  }

  async function badge(): Promise<number> {
    return (await request(app.getHttpServer()).get('/api/app/terminal-work-counts').set('Authorization', `Bearer ${pda}`).expect(200)).body.materialPicking;
  }

  async function requestOf(order: bigint): Promise<bigint> {
    return (await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } })).source_document_id;
  }

  /** 관리웹 출고 요청 상세의 첫 줄. */
  async function requestLine(order: bigint) {
    const res = await request(app.getHttpServer()).get(`/api/logistics/material-issue-requests/${await requestOf(order)}`).set('Cookie', fx.cookie).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/material-issue-requests/{materialIssueRequestId}');
    expect(validate(res.body) ? [] : validate.errors).toEqual([]);
    return res.body.lines[0];
  }

  /** [지시서 상태, 요청 상태]. */
  async function statusOf(order: bigint): Promise<string[]> {
    const picking = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
    const source = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: picking.source_document_id } });
    return [picking.status_code, source.status_code];
  }

  /** 아직 나가지 않은 집은 LOT 을 모두 출고한다. */
  async function issue(picked: request.Response['body'], status = 201): Promise<request.Response['body']> {
    type Line = { pickingLineId: number; itemId: number; uomId: number; locationId: number; pickedLots: { lotId: number; qty: number; issuedQty: number }[] };
    const lines = (picked.lines as Line[]).flatMap((line) => line.pickedLots.filter((lot) => lot.qty > lot.issuedQty).map((lot) => ({ line, lot })));
    const res = await send('goods-issues', {
      ...moments(),
      issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: picked.pickingOrder.pickingOrderId,
      sourceWarehouseId: Number(mat.warehouseId), issuedAt: new Date().toISOString(), postImmediately: true,
      lines: lines.map(({ line, lot }) => ({
        pickingLineId: line.pickingLineId, itemId: line.itemId, lotId: lot.lotId, issueQty: lot.qty - lot.issuedQty, uomId: line.uomId, sourceLocationId: line.locationId,
      })),
    }).expect(status);
    return res.body;
  }

  const cancel = (issued: { goodsIssueId: number }) => send(`goods-issues/${issued.goodsIssueId}:cancel`, { cancelReason: '잘못 보냄' }).expect(200);

  function linesOf(order: bigint) {
    return prisma.picking_line.findMany({ where: { picking_order_id: order }, orderBy: { line_no: 'asc' } });
  }

  async function balance(lotId: bigint) {
    const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lotId, warehouse_id: mat.warehouseId } });
    return { onHand: row.on_hand_qty.toNumber(), picked: row.picked_qty.toNumber(), available: row.available_qty?.toNumber() };
  }

  function responseContract() {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
    const pointer = '/paths/~1logistics~1picking-orders~1{pickingOrderId}:pick-item/post/responses/200/content/application~1json/schema';
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function terminalToken(code: string, warehouseId: bigint | null, type = 'MOBILE'): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
