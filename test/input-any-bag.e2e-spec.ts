/**
 * POP 투입은 봉지 번호로 막지 않는다(사용자 결정 2026-12-23) — 다른 W/O 로 출고된 안 쓴 봉지는 받고 두 W/O 의 봉지를 서로 바꾼다.
 * PDA 출고 없이 생산 창고에서 가져온 봉지도 받고, 서버가 출고와 안 쓴 봉지 반납을 적는다. 자재 창고 봉지는 거절한다. 미리 판정은 등록과 같은 답을 낸다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { receivedTransferQty, transferCoverage } from '../src/core/material-issue/planned-stock';
import { PrismaService } from '../src/prisma/prisma.service';
import { pendingTransfers } from '../src/production/material-consumption/transfer-auto-input';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };

describe('POP 투입 — 봉지를 지정하지 않는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `ANB${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const workOrder = async (size = 100) => (await fx.released('x_10', size, 1)).workOrderId;
  const scan = (workOrderId: bigint, lot: Lot, qty = 1, hour = 5) => fx.wip.consumeOnly(workOrderId, lot, qty, AT(hour));
  const check = async (workOrderId: bigint, lot: Lot) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lot.lotId) }).set('Cookie', fx.cookie).expect(200)).body;
  /** 그 W/O 가 LOT 마다 가진 남은 양 — 0 은 뺀다. */
  async function held(workOrderId: bigint): Promise<Record<string, number>> {
    const { body } = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return Object.fromEntries((body.items as { lotId: number; remainingQty: number }[]).filter((row) => row.remainingQty > 0).map((row) => [String(row.lotId), row.remainingQty]));
  }
  async function rejected(workOrderId: bigint, lot: Lot, code: string, message: RegExp) {
    const { body } = await scan(workOrderId, lot).expect(400);
    expect(body.errors[0]).toMatchObject({ field: 'lotId', code, message: expect.stringMatching(message) as string });
    expect(await check(workOrderId, lot)).toMatchObject({ accepted: false, code, message: body.errors[0].message as string });
  }
  const id = (lot: Lot) => String(lot.lotId);
  /** 생산 창고에 있고 출고하지 않은 봉지. */
  async function stocked(qty: number): Promise<Lot> {
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, qty);
    return lot;
  }

  it('작업 시작 한 개분 — 출고·넘겨받음·생산 창고 투입 스캔으로 자재 부족이 풀린다', async () => {
    const [from, to, direct] = [await workOrder(), await workOrder(), await workOrder()];
    const shortage = async (id: bigint) => (await fx.http().get(`/api/production/work-orders/${id}/result-check`)
      .query({ goodQty: 1, purpose: 'START' }).set('Cookie', fx.cookie).expect(200)).body.materialShortage;
    expect(await shortage(from)).toBeNull();
    const where = { process_id: fx.wip.ids.p10 };
    await prisma.process.update({ where, data: { material_ready_required: true } });
    try {
      const missing = { items: [{ itemId: Number(fx.wip.ids.itemA), requiredQty: 1, heldQty: 0, shortageQty: 1 }] };
      expect(await shortage(from)).toMatchObject(missing);
      const lot = await fx.issuedLot(from, 10, AT(0));
      expect(await shortage(from)).toEqual({ basis: 'HELD', items: [] });
      expect(await shortage(to)).toMatchObject(missing);
      await fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', fx.cookie)
        .set('Idempotency-Key', randomUUID()).send({ kind: 'TRANSFER', lotId: Number(lot.lotId), qty: 10, toWorkOrderId: Number(to) }).expect(201);
      expect(await shortage(to)).toEqual({ basis: 'HELD', items: [] });
      expect(await shortage(from)).toMatchObject(missing);
      expect(await shortage(direct)).toMatchObject(missing);
      await scan(direct, await stocked(10), 10).expect(201);
      expect(await shortage(direct)).toEqual({ basis: 'HELD', items: [] });
    } finally {
      await prisma.process.update({ where, data: { material_ready_required: false } });
    }
  });

  it('다른 W/O 의 안 쓴 봉지를 스캔하면 두 W/O 의 봉지가 서로 바뀌고 재고는 움직이지 않는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const own = await fx.issuedLot(mine, 30, AT(0));
    const theirs = await fx.issuedLot(other, 30, AT(0));
    const ledger = () => prisma.inventory_transaction_line.count({ where: { lot_id: { in: [own.lotId, theirs.lotId] } } });
    const before = await ledger();

    expect(await check(mine, theirs)).toMatchObject({ accepted: true, remainingQty: 30 });
    await scan(mine, theirs, 30).expect(201);
    expect(await held(mine)).toEqual({ [id(theirs)]: 30 });
    expect(await held(other)).toEqual({ [id(own)]: 30 });
    expect(await ledger()).toBe(before);

    // 작업 시작이 바꿔 준 봉지를 투입으로 적지 않고, 받은 만큼 내줬으므로 출고 요청의 남은 양도 줄지 않는다.
    expect(await pendingTransfers(prisma, other)).toEqual([]);
    expect((await receivedTransferQty(prisma, [mine, other])).size).toBe(0);

    // 바꿔 준 봉지는 받은 W/O 에서 안 쓴 봉지다 — 그대로 스캔한다.
    await scan(other, own, 30).expect(201);
    await rejected(mine, own, 'INVALID', /이미 쓴 자재/);
  });

  it('봉지 크기가 다르면 같은 양만 바꾸고, 같은 크기 봉지를 먼저 내준다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const same = await fx.issuedLot(mine, 20, AT(0));
    const big = await fx.issuedLot(mine, 50, AT(1));
    const [first, second] = [await fx.issuedLot(other, 20, AT(0)), await fx.issuedLot(other, 15, AT(0))];

    await scan(mine, first).expect(201);
    expect(await held(other)).toEqual({ [id(same)]: 20, [id(second)]: 15 });
    await scan(mine, second).expect(201);
    expect(await held(mine)).toEqual({ [id(first)]: 20, [id(second)]: 15, [id(big)]: 35 });
    expect(await held(other)).toEqual({ [id(same)]: 20, [id(big)]: 15 });
  });

  it('내줄 봉지가 없으면 그대로 받는다 · 이미 투입한 봉지는 내주지 않는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const used = await fx.issuedLot(mine, 10, AT(0));
    await scan(mine, used).expect(201);
    const theirs = await fx.issuedLot(other, 10, AT(0));
    await scan(mine, theirs).expect(201);
    expect(await held(mine)).toEqual({ [id(used)]: 10, [id(theirs)]: 10 });
    expect(await held(other)).toEqual({});
  });

  it('PDA 출고 없이 가져온 생산 창고 봉지를 스캔하면 그 봉지가 출고되고 안 쓴 봉지가 그만큼 돌아온다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 30, AT(0));
    const bag = await stocked(30);

    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 30 });
    const consumptionId = BigInt((await scan(mine, bag, 30).expect(201)).body.materialConsumptionId as number);
    expect(await held(mine)).toEqual({ [id(bag)]: 30 });
    expect([await fx.onHand(bag.lotId), await fx.onHand(own.lotId)]).toEqual([0, 30]);

    const issue = await prisma.goods_issue.findFirstOrThrow({ where: { auto_consumption_id: consumptionId } });
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: issue.source_document_id } });
    const request = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: order.source_document_id } });
    expect([issue.status_code, order.status_code, request.status_code]).toEqual(['POSTED', 'POSTED', 'POSTED']);
    const returned = await prisma.material_return.findFirstOrThrow({ where: { auto_consumption_id: consumptionId }, include: { material_return_line: true } });
    expect(returned.material_return_line.map((row) => [row.lot_id, Number(row.return_qty), row.work_order_id, row.destination_location_id])).toEqual([[own.lotId, 30, mine, fx.ids.gLocation]]);

    // 돌아온 봉지는 창고 재고다 — 다른 W/O 도, 이 W/O 도 다시 스캔할 수 있다.
    const other = await workOrder();
    await scan(other, own, 30).expect(201);
    expect(await held(other)).toEqual({ [id(own)]: 30 });
    expect(await fx.onHand(own.lotId)).toBe(0);
  });

  it('생산 창고 봉지 — 크기가 다르면 같은 양만 돌려놓고, 돌려놓을 봉지가 모자라면 남은 출고 요청을 채운다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 50, AT(0));
    const [first, second, third] = [await stocked(20), await stocked(40), await stocked(10)];
    await scan(mine, first).expect(201);
    expect(await held(mine)).toEqual({ [id(first)]: 20, [id(own)]: 30 });
    await scan(mine, second).expect(201);
    await scan(mine, third).expect(201);
    // 40 은 맞바꿀 30 으로 모자라 남은 요청(100)에서 빠지고, 10 은 다시 맞바꾼다.
    expect(await held(mine)).toEqual({ [id(own)]: 20, [id(first)]: 20, [id(second)]: 40, [id(third)]: 10 });
    expect(await fx.onHand(own.lotId)).toBe(30);
  });

  it('같은 멱등 키로 다시 보내면 한 번만 출고한다', async () => {
    const mine = await workOrder();
    const bag = await stocked(10);
    const key = randomUUID();
    const send = () => fx.wip.consumeOnly(mine, bag, 10, AT(5), key);
    await send().expect(201);
    await send();
    expect(await held(mine)).toEqual({ [id(bag)]: 10 });
    expect(await prisma.material_consumption.count({ where: { work_order_id: mine } })).toBe(1);
    expect(await prisma.goods_issue.count({ where: { goods_issue_line: { some: { lot_id: bag.lotId } } } })).toBe(1);
  });

  it('반납한 봉지를 다시 스캔하면 다시 출고된다', async () => {
    const mine = await workOrder();
    const bag = await fx.issuedLot(mine, 10, AT(0));
    await fx.returnLot(bag.lotId, 10).expect(201);
    await scan(mine, bag, 10).expect(201);
    expect(await held(mine)).toEqual({ [id(bag)]: 10 });
    expect(await fx.onHand(bag.lotId)).toBe(0);
  });

  it('서버가 일부를 창고로 돌린 봉지도 현장 반납은 따로 센다 — 창고가 받을 때까지 최종 마감을 막고, 받은 반납은 그 W/O 에 붙는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const own = await fx.issuedLot(mine, 50, AT(0));
    await scan(mine, await stocked(20), 20).expect(201);
    expect(await fx.onHand(own.lotId)).toBe(20);
    const adjust = (body: object) => fx.http().post(`/api/production/work-orders/${mine}/close-adjustments`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send({ lotId: Number(own.lotId), ...body });
    await adjust({ kind: 'TRANSFER', qty: 10, toWorkOrderId: Number(other) }).expect(201);
    const state = async () => {
      const { body } = await fx.preview(mine).expect(200);
      const row = (body.lots as { lotId: number; returnedQty: number; remainingQty: number }[]).find((lot) => lot.lotId === Number(own.lotId));
      return { waiting: body.returnNotReceivedLotNos as string[], returned: row?.returnedQty, remaining: row?.remainingQty };
    };
    const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: own.lotId } });

    // 가진 40 가운데 20 은 이미 창고로 돌아갔다 — 라인에 남은 20 보다 많이 반납할 수 없다.
    await adjust({ kind: 'FIELD_RETURN', qty: 21 }).expect(409);
    await adjust({ kind: 'FIELD_RETURN', qty: 5 }).expect(201);
    expect(await state()).toEqual({ waiting: [lotNo], returned: 25, remaining: 15 });

    // W/O 를 고르지 않고 받은 반납 — 이관받은 W/O 가 아니라 현장 반납을 적은 W/O 의 것이다.
    await fx.returnLot(own.lotId, 5, AT(6)).expect(201);
    expect(await state()).toEqual({ waiting: [], returned: 25, remaining: 15 });
  });

  it('자재 창고 봉지 · 다른 출고로 피킹한 봉지 · 보류한 봉지 · 남은 것이 없는 봉지는 거절한다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 10, AT(0));
    const material = await prisma.warehouse.create({ data: {
      plant_id: fx.wip.ids.plant, business_unit_id: fx.wip.ids.unit, warehouse_code: `${fx.prefix}-M`, warehouse_name: '자재창고', warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION',
    } });
    const shelf = await prisma.location.create({ data: { warehouse_id: material.warehouse_id, location_code: `${fx.prefix}-M-1`, location_name: '선반', location_type_code: 'BIN' } });
    const inMaterial = await fx.materialLot();
    await fx.stock(inMaterial.lotId, 10, shelf.location_id);
    await rejected(mine, inMaterial, 'INVALID', /생산 창고로 옮기지 않은/);
    expect(await fx.onHand(inMaterial.lotId)).toBe(10);

    const picked = await stocked(10);
    await prisma.inventory_balance.updateMany({ where: { lot_id: picked.lotId }, data: { picked_qty: 10 } });
    await rejected(mine, picked, 'INVALID', /다른 출고로 피킹한/);
    const onHold = await stocked(10);
    const { app_user_id: heldBy } = await prisma.app_user.findFirstOrThrow();
    await prisma.lot_hold.create({ data: { lot_id: onHold.lotId, held_by: heldBy, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date(AT(0)) } });
    await rejected(mine, onHold, 'INVALID', /투입할 수 없는 상태/);
    await rejected(mine, await fx.materialLot(), 'INVALID', /남은 수량이 없는/);
    expect(await held(mine)).toEqual({ [id(own)]: 10 });

    const vi = await fx.http().get(`/api/production/work-orders/${mine}/input-check`).query({ lotId: Number(inMaterial.lotId) })
      .set('Cookie', fx.cookie).set('Accept-Language', 'vi').expect(200);
    expect(vi.body.message).not.toMatch(/[가-힣]/);
  });

  it('일부만 반납한 봉지 — 라인에 남은 양을 투입하면 창고 재고는 그대로이고, 다 쓴 뒤 다시 스캔하면 돌아간 양이 출고된다', async () => {
    const mine = await workOrder();
    const bag = await fx.issuedLot(mine, 25, AT(0));
    await fx.returnLot(bag.lotId, 10).expect(201);
    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 15 });
    await scan(mine, bag, 15).expect(201);
    expect(await fx.onHand(bag.lotId)).toBe(10);

    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 10 });
    await scan(mine, bag, 10).expect(201);
    expect(await fx.onHand(bag.lotId)).toBe(0);
    expect(await held(mine)).toEqual({ [id(bag)]: 25 });
  });

  it('다 투입한 뒤 일부를 반납한 봉지 — 모자란 만큼 창고에서 나가고, 창고에 없으면 지금처럼 투입만 적는다', async () => {
    const mine = await workOrder();
    const bag = await fx.issuedLot(mine, 25, AT(0));
    await scan(mine, bag, 25).expect(201);
    await fx.returnLot(bag.lotId, 10).expect(201);
    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 10 });
    await scan(mine, bag, 10).expect(201);
    expect([await fx.onHand(bag.lotId), await held(mine)]).toEqual([0, { [id(bag)]: 25 }]);
    await scan(mine, bag, 5).expect(201);
    expect(await held(mine)).toEqual({ [id(bag)]: 25 });
  });

  it('다른 W/O 가 이미 썼거나 쓴 것을 알 수 없는 봉지는 거절한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    await fx.issuedLot(mine, 10, AT(0));
    const used = await fx.issuedLot(other, 10, AT(0));
    await scan(other, used).expect(201);
    await rejected(mine, used, 'INVALID', /이미 쓴 자재/);

    const noScan = (await fx.released('abc1_20', 10, 1)).workOrderId;
    await rejected(mine, await fx.issuedLot(noScan, 10, AT(0)), 'INVALID', /이미 쓴 자재/);
    const left = await fx.issuedLot(other, 10, AT(0));
    await fx.markFinalized(other);
    await rejected(mine, left, 'INVALID', /이미 쓴 자재/);
  });

  it.each(['다른 W/O 의 봉지', '생산 창고 봉지'])('두 W/O 가 %s를 동시에 스캔하면 하나만 받는다 — 봉지를 잠근 일이 끝나기를 기다린다', async (kind) => {
    const [a, b, other] = [await workOrder(), await workOrder(), await workOrder()];
    const bag = kind === '생산 창고 봉지' ? await stocked(10) : await fx.issuedLot(other, 10, AT(0));
    let answered = 0;
    let scans: Promise<number[]> = Promise.resolve([]);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${bag.lotId} FOR SHARE`;
      scans = Promise.all([a, b].map(async (workOrderId) => {
        const { status } = await scan(workOrderId, bag);
        answered += 1;
        return status;
      }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(answered).toBe(0);
    });
    expect([...(await scans)].sort()).toEqual([201, 400]);
    expect(Object.values({ ...(await held(a)), ...(await held(b)) })).toEqual([10]);
  });

  it('투입을 취소하면 봉지는 안 쓴 채 남아 원래 W/O 가 다시 가져갈 수 있다 · 자동 이관은 따로 취소하지 못한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const own = await fx.issuedLot(mine, 10, AT(0));
    const theirs = await fx.issuedLot(other, 10, AT(0));
    const consumptionId = (await scan(mine, theirs).expect(201)).body.materialConsumptionId as number;
    const swap = await prisma.work_order_close_adjustment.findFirstOrThrow({ where: { work_order_id: mine, lot_id: own.lotId } });
    await fx.http().post(`/api/production/work-orders/${mine}/close-adjustments/${swap.work_order_close_adjustment_id}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).expect(409);

    // 투입 취소의 효과(취소 상태)만 심는다 — 취소 길은 material-consumption-cancel e2e 가 본다.
    await prisma.material_consumption.update({ where: { material_consumption_id: BigInt(consumptionId) }, data: { status_code: 'CANCELLED' } });
    await scan(other, theirs).expect(201);
    expect(await held(mine)).toEqual({ [id(own)]: 10 });
    expect(await held(other)).toEqual({ [id(theirs)]: 10 });

    // 같은 봉지가 다시 오가도 받는다.
    await prisma.material_consumption.updateMany({ where: { work_order_id: other }, data: { status_code: 'CANCELLED' } });
    await scan(mine, theirs).expect(201);
    expect(await held(mine)).toEqual({ [id(theirs)]: 10 });
    expect(await held(other)).toEqual({ [id(own)]: 10 });
  });

  describe('사람이 이관한 봉지를 보낸 W/O 가 다시 스캔한다', () => {
    const adjust = (from: bigint, body: object) => fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send(body);
    const transfer = async (from: bigint, to: bigint, lot: Lot, qty: number) =>
      (await adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) }).expect(201)).body as { adjustmentId: number };

    it('받은 W/O 가 아직 안 썼으면 되가져온다 — 받은 W/O 는 그 봉지를 투입으로 적지 않고, 처음 이관은 취소하지 못한다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      const { adjustmentId } = await transfer(mine, other, bag, 25);
      expect((await pendingTransfers(prisma, other)).map((row) => row.lotId)).toEqual([bag.lotId]);

      expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 25 });
      await scan(mine, bag, 25).expect(201);
      expect([await held(mine), await held(other)]).toEqual([{ [id(bag)]: 25 }, {}]);
      expect(await pendingTransfers(prisma, other)).toEqual([]);
      await rejected(other, bag, 'INVALID', /이미 쓴 자재/);
      await fx.http().post(`/api/production/work-orders/${mine}/close-adjustments/${adjustmentId}:cancel`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).expect(409);
    });

    it('받은 W/O 가 이미 투입했으면 거절한다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      await transfer(mine, other, bag, 25);
      await scan(other, bag, 25).expect(201);
      await rejected(mine, bag, 'INVALID', /이미 쓴 자재/);
      expect(await prisma.material_consumption.count({ where: { work_order_id: mine } })).toBe(0);
    });

    it('되가져온 만큼 받은 W/O 의 출고 요청이 다시 열리고 피킹 지시가 나온다 — 받은 W/O 가 그 봉지를 도로 찾으면 다시 채워진다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 100, AT(0));
      const covered = async () => [...(await transferCoverage(prisma, [other])).values()].map(Number);
      const { material_issue_request_id: requestId } = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: other } });
      const openPickings = () => prisma.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId, status_code: 'REGISTERED' } });
      await transfer(mine, other, bag, 100);
      expect([await covered(), await openPickings()]).toEqual([[100], 0]);

      const consumptionId = BigInt((await scan(mine, bag, 100).expect(201)).body.materialConsumptionId as number);
      expect([await covered(), await openPickings()]).toEqual([[], 1]);

      await prisma.material_consumption.update({ where: { material_consumption_id: consumptionId }, data: { status_code: 'CANCELLED' } });
      await scan(other, bag, 100).expect(201);
      expect([await held(mine), await held(other), await covered()]).toEqual([{}, { [id(bag)]: 100 }, [100]]);
    });

    it('맞바꿔 준 봉지가 있으면 받은 W/O 의 출고 요청은 채워진 채다', async () => {
      const [mine, other, third] = [await workOrder(), await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      const spare = await fx.issuedLot(third, 25, AT(0));
      await transfer(mine, other, bag, 25);
      await scan(third, bag, 25).expect(201);
      expect(await held(other)).toEqual({ [id(spare)]: 25 });
      expect([...(await transferCoverage(prisma, [other])).values()].map(Number)).toEqual([25]);
    });

    it('일부만 넘긴 봉지는 남은 양을 그대로 투입한다 — 넘긴 양은 받은 W/O 에 남는다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      await transfer(mine, other, bag, 10);
      await scan(mine, bag, 15).expect(201);
      expect([await held(mine), await held(other)]).toEqual([{ [id(bag)]: 15 }, { [id(bag)]: 10 }]);
    });
  });

  it('바꾼 W/O 를 최종 마감하면 계보가 실제로 스캔한 봉지로 이어진다 — 다른 W/O 의 봉지 · 생산 창고 봉지', async () => {
    const { workOrderId: mine, slots } = await fx.released('x_10', 10, 1);
    const other = await workOrder(10);
    const own = await fx.issuedLot(mine, 10, AT(0));
    const theirs = await fx.issuedLot(other, 10, AT(0));
    await scan(mine, theirs, 10).expect(201);
    await fx.result(mine, slots[0].lot_id, 10, AT(6)).expect(201);
    expect((await fx.finalize(mine)).status).toBe(200);
    expect((await fx.relationsOf(mine)).map((row) => [row.source_lot_id, Number(row.material_qty)])).toEqual([[theirs.lotId, 10]]);
    expect(await held(other)).toEqual({ [id(own)]: 10 });

    const next = await fx.released('x_10', 10, 1);
    await fx.issuedLot(next.workOrderId, 10, AT(0));
    const bag = await stocked(10);
    await scan(next.workOrderId, bag, 10).expect(201);
    await fx.result(next.workOrderId, next.slots[0].lot_id, 10, AT(6)).expect(201);
    expect((await fx.finalize(next.workOrderId)).status).toBe(200);
    expect((await fx.relationsOf(next.workOrderId)).map((row) => [row.source_lot_id, Number(row.material_qty)])).toEqual([[bag.lotId, 10]]);
  });
});
