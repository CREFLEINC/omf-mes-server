/**
 * 생산 창고 봉지는 투입 스캔이 곧 출고다 · 다른 W/O 로 출고된 봉지는 거절하고 이관을 안내한다 · 스캔하지 않은 봉지는 서버가 옮기지 않는다(사용자 결정 2027-01-01).
 * 미리 판정은 등록과 같은 답을 낸다. 2026-12-23 부터 자동으로 바꾼 봉지의 기록은 남아 있어 그 읽기도 본다.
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

describe('POP 투입 — 이 W/O 로 출고하지 않은 봉지 (e2e)', () => {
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
  const heldBy = async (workOrderId: bigint) => {
    const { work_order_no: no } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return new RegExp(`^다른 W/O\\(${no}\\)로 출고된 자재입니다\\. .*먼저 이관하세요\\.$`);
  };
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

  it('다른 W/O 로 출고된 안 쓴 봉지는 그 W/O 번호를 알려 거절하고, 두 W/O 의 봉지는 그대로다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const [own, theirs] = [await fx.issuedLot(mine, 30, AT(0)), await fx.issuedLot(other, 30, AT(0))];
    await rejected(mine, theirs, 'INVALID', await heldBy(other));
    expect([await held(mine), await held(other)]).toEqual([{ [id(own)]: 30 }, { [id(theirs)]: 30 }]);
    expect(await prisma.work_order_close_adjustment.count({ where: { lot_id: { in: [own.lotId, theirs.lotId] } } })).toBe(0);
    await scan(other, theirs, 30).expect(201);
  });

  it('PDA 출고 없이 가져온 생산 창고 봉지를 스캔하면 그 봉지만 출고된다 — 출고해 두고 안 쓴 봉지는 그대로 남는다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 30, AT(0));
    const bag = await stocked(30);

    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 30 });
    const consumptionId = BigInt((await scan(mine, bag, 30).expect(201)).body.materialConsumptionId as number);
    expect(await held(mine)).toEqual({ [id(own)]: 30, [id(bag)]: 30 });
    expect([await fx.onHand(bag.lotId), await fx.onHand(own.lotId)]).toEqual([0, 0]);

    const issue = await prisma.goods_issue.findFirstOrThrow({ where: { auto_consumption_id: consumptionId } });
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: issue.source_document_id } });
    const request = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: order.source_document_id } });
    // 원래 출고 요청(100)을 30 채웠다 — 나머지는 아직 나갈 것이라 요청은 열려 있다.
    expect([issue.status_code, order.status_code, request.status_code, request.work_order_id]).toEqual(['POSTED', 'POSTED', 'REGISTERED', mine]);
    expect(await prisma.material_return_line.count({ where: { lot_id: own.lotId } })).toBe(0);
  });

  it('이 W/O 가 피킹만 한 봉지는 출고를 완료하라고 거절한다', async () => {
    const mine = await workOrder();
    const bag = await stocked(10);
    const { material_issue_request_id: requestId } = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: mine } });
    const line = await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: requestId } });
    const order = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });
    await prisma.picking_line.create({ data: {
      picking_order_id: order.picking_order_id, line_no: 99, item_id: bag.itemId, lot_id: bag.lotId, location_id: fx.ids.gLocation, planned_qty: 10, picked_qty: 10,
      uom_id: fx.uom, status_code: 'REGISTERED', recommended: false, material_issue_request_line_id: line.material_issue_request_line_id,
    } });
    await prisma.inventory_balance.updateMany({ where: { lot_id: bag.lotId }, data: { picked_qty: 10 } });
    await rejected(mine, bag, 'INVALID', /^피킹만 하고 출고하지 않은 자재입니다/);
    await rejected(await workOrder(), bag, 'INVALID', /다른 출고로 피킹한/);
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

  it('전에 서버가 일부를 창고로 돌린 봉지도 현장 반납은 따로 센다 — 창고가 받을 때까지 최종 마감을 막고, 받은 반납은 그 W/O 에 붙는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const own = await fx.issuedLot(mine, 50, AT(0));
    const consumptionId = BigInt((await scan(mine, await stocked(20), 20).expect(201)).body.materialConsumptionId as number);
    await fx.returnLot(own.lotId, 20).expect(201);
    await prisma.material_return.updateMany({ where: { material_return_line: { some: { lot_id: own.lotId } } }, data: { auto_consumption_id: consumptionId } });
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

  it('두 W/O 가 생산 창고 봉지를 동시에 스캔하면 하나만 받는다 — 봉지를 잠근 일이 끝나기를 기다린다', async () => {
    const [a, b] = [await workOrder(), await workOrder()];
    const bag = await stocked(10);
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

  it('판정한 뒤 저장하기 전에 봉지가 이관되면 다시 스캔하게 한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const bag = await fx.issuedLot(mine, 10, AT(0));
    let scanning: Promise<{ status: number; message: string }> | null = null;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${bag.lotId} FOR UPDATE`;
      scanning = scan(mine, bag, 10).then(({ status, body }) => ({ status, message: body.errors?.[0]?.message as string }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      await tx.work_order_close_adjustment.create({ data: {
        work_order_id: mine, to_work_order_id: other, kind_code: 'TRANSFER', item_id: bag.itemId, lot_id: bag.lotId, qty: 10, uom_id: fx.uom,
        created_by: (await tx.app_user.findFirstOrThrow()).app_user_id,
      } });
    });
    expect(await scanning).toEqual({ status: 400, message: '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.' });
    await rejected(mine, bag, 'INVALID', await heldBy(other));
  });

  it('전에 자동으로 맞바뀐 봉지는 작업 시작이 투입으로 적지 않고 출고 요청을 채우지 않으며, 그 이관은 취소하지 못한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const [own, theirs] = [await fx.issuedLot(mine, 30, AT(0)), await fx.issuedLot(other, 30, AT(0))];
    await fx.autoSwap({ workOrderId: mine, lot: own }, { workOrderId: other, lot: theirs }, 30);
    expect([await held(mine), await held(other)]).toEqual([{ [id(theirs)]: 30 }, { [id(own)]: 30 }]);
    expect(await pendingTransfers(prisma, other)).toEqual([]);
    expect((await receivedTransferQty(prisma, [mine, other])).size).toBe(0);
    await scan(other, own, 30).expect(201);

    const swap = await prisma.work_order_close_adjustment.findFirstOrThrow({ where: { work_order_id: mine, lot_id: own.lotId } });
    await fx.http().post(`/api/production/work-orders/${mine}/close-adjustments/${swap.work_order_close_adjustment_id}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).expect(409);
  });

  describe('사람이 이관한 봉지를 보낸 W/O 가 다시 스캔한다', () => {
    const adjust = (from: bigint, body: object) => fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send(body);
    const transfer = (from: bigint, to: bigint, lot: Lot, qty: number) =>
      adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) }).expect(201);

    it('받은 W/O 가 아직 안 썼으면 그 W/O 번호를 알려 거절하고, 봉지는 받은 W/O 에 남는다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      await transfer(mine, other, bag, 25);
      await rejected(mine, bag, 'INVALID', await heldBy(other));
      expect([await held(mine), await held(other)]).toEqual([{}, { [id(bag)]: 25 }]);
      await scan(other, bag, 25).expect(201);
    });

    it('받은 W/O 가 이미 투입했으면 거절한다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const bag = await fx.issuedLot(mine, 25, AT(0));
      await transfer(mine, other, bag, 25);
      await scan(other, bag, 25).expect(201);
      await rejected(mine, bag, 'INVALID', /이미 쓴 자재/);
      expect(await prisma.material_consumption.count({ where: { work_order_id: mine } })).toBe(0);
    });

    it('이관받은 봉지가 전에 자동으로 맞바뀌었어도 받은 W/O 의 출고 요청은 채워진 채다', async () => {
      const [mine, other, third] = [await workOrder(), await workOrder(), await workOrder()];
      const [bag, spare] = [await fx.issuedLot(mine, 25, AT(0)), await fx.issuedLot(third, 25, AT(0))];
      await transfer(mine, other, bag, 25);
      await fx.autoSwap({ workOrderId: third, lot: spare }, { workOrderId: other, lot: bag }, 25);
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

  it('생산 창고 봉지를 투입한 W/O 를 최종 마감하면 계보가 실제로 스캔한 봉지로 이어진다', async () => {
    const next = await fx.released('x_10', 10, 1);
    const bag = await stocked(10);
    await scan(next.workOrderId, bag, 10).expect(201);
    await fx.result(next.workOrderId, next.slots[0].lot_id, 10, AT(6)).expect(201);
    expect((await fx.finalize(next.workOrderId)).status).toBe(200);
    expect((await fx.relationsOf(next.workOrderId)).map((row) => [row.source_lot_id, Number(row.material_qty)])).toEqual([[bag.lotId, 10]]);
  });
});
