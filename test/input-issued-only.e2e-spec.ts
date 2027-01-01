/**
 * 자재 투입은 이 W/O 로 출고됐거나 사람이 이관해 준 봉지만 받는다(사용자 결정 2027-01-01). 거절하면 재고도 다른 W/O 도 그대로다.
 * 미리 판정은 등록과 같은 답을 낸다. 2026-12-23 부터 자동으로 만든 출고 · 반납 · 이관 기록은 남아 있어 그 읽기도 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { receivedTransferQty } from '../src/core/material-issue/planned-stock';
import { PrismaService } from '../src/prisma/prisma.service';
import { pendingTransfers } from '../src/production/material-consumption/transfer-auto-input';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
const ORDERS = '/api/logistics/picking-orders';
const NOT_ISSUED = '이 W/O로 출고되지 않은 자재입니다. PDA에서 출고한 뒤 다시 스캔하세요.';
const PICKED_ONLY = '피킹만 하고 출고하지 않은 자재입니다. PDA에서 출고를 완료한 뒤 다시 스캔하세요.';
const OVER_ISSUED = '출고한 양보다 많이 투입했습니다. 모자란 양을 PDA에서 출고하세요.';
type Lot = { lotId: bigint; itemId: bigint; lotNo: string };

describe('자재 투입 — 이 W/O 로 출고된 봉지만 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pda = '';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `ISO${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-PDA`, plant_id: fx.wip.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING',
    } });
    pda = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.wip.ids.plant) });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const workOrder = async () => (await fx.released('x_10', 100, 1)).workOrderId;
  const scan = (workOrderId: bigint, lot: Lot, qty = 1, key = randomUUID()) => fx.wip.consumeOnly(workOrderId, lot, qty, AT(5), key);
  const check = async (workOrderId: bigint, lot: Lot, locale = 'ko') =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lot.lotId) })
      .set('Cookie', fx.cookie).set('Accept-Language', locale).expect(200)).body;
  const inputs = (workOrderId: bigint) => prisma.material_consumption.count({ where: { work_order_id: workOrderId } });
  /** 등록과 미리 판정이 같은 문구로 거절하고 투입이 서지 않는다 — 베트남어 문구도 있다. */
  async function rejected(workOrderId: bigint, lot: Lot, message: string | RegExp, qty = 1) {
    const before = await inputs(workOrderId);
    const { body } = await scan(workOrderId, lot, qty).expect(400);
    expect(body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: typeof message === 'string' ? message : expect.stringMatching(message) as string })]);
    expect(await check(workOrderId, lot)).toEqual({ accepted: false, field: 'lotId', code: 'INVALID', message: body.errors[0].message as string });
    expect((await check(workOrderId, lot, 'vi')).message).not.toMatch(/[가-힣]/);
    expect(await inputs(workOrderId)).toBe(before);
  }
  /** 그 W/O 가 LOT 마다 가진 남은 양 — 0 은 뺀다. */
  async function held(workOrderId: bigint): Promise<Record<string, number>> {
    const { body } = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return Object.fromEntries((body.items as { lotId: number; remainingQty: number }[]).filter((row) => row.remainingQty > 0).map((row) => [String(row.lotId), row.remainingQty]));
  }
  const id = (lot: Lot) => String(lot.lotId);
  const heldBy = async (workOrderId: bigint) => {
    const { work_order_no: no } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return `다른 W/O(${no})로 출고된 자재입니다. 이 W/O로 출고된 자재를 스캔하거나, 같은 라인에서 이어 쓰려면 먼저 이관하세요.`;
  };
  async function stocked(qty: number): Promise<Lot> {
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, qty);
    return lot;
  }
  const adjust = (from: bigint, body: object) => fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', fx.cookie)
    .set('Idempotency-Key', randomUUID()).send(body);
  const transfer = (from: bigint, to: bigint, lot: Lot, qty: number) => adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) }).expect(201);
  const asPda = (test: request.Test) => test.set('Authorization', `Bearer ${pda}`).set('X-Worker-No', fx.wip.workerNo);

  it('생산 창고 봉지는 피킹하고 출고를 마쳐야 받는다 — 거절된 투입을 같은 멱등 키로 다시 보내면 받는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const { material_issue_request_id: requestId } = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: mine } });
    const { picking_order_id: orderId } = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });
    const bag = await stocked(100);
    const key = randomUUID();
    await rejected(mine, bag, NOT_ISSUED);
    await scan(mine, bag, 100, key).expect(400);
    expect(await fx.onHand(bag.lotId)).toBe(100);

    await asPda(fx.http().post(`${ORDERS}/${orderId}:pick-lot`)).set('Idempotency-Key', randomUUID())
      .send({ lotNo: bag.lotNo, businessDate: '2026-12-08', occurredAt: AT(6) }).expect(200);
    await rejected(mine, bag, PICKED_ONLY);
    await rejected(other, bag, /다른 출고로 피킹한/);

    const { body: preview } = await asPda(fx.http().get(`${ORDERS}/${orderId}/completion-preview`)).expect(200);
    await asPda(fx.http().post(`${ORDERS}/${orderId}:complete`)).set('Idempotency-Key', randomUUID())
      .send({ businessDate: '2026-12-08', occurredAt: AT(7), token: preview.token as string, confirmUnpicked: true }).expect(200);
    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 100 });
    await scan(mine, bag, 100, key).expect(201);
    expect([await held(mine), await inputs(mine)]).toEqual([{ [id(bag)]: 100 }, 1]);
  });

  it('다른 W/O 로 출고된 안 쓴 봉지는 그 W/O 번호를 알려 거절하고, 두 W/O 의 봉지는 그대로다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const [own, theirs] = [await fx.issuedLot(mine, 30, AT(0)), await fx.issuedLot(other, 30, AT(0))] as [Lot, Lot];
    await rejected(mine, theirs, await heldBy(other));
    expect([await held(mine), await held(other)]).toEqual([{ [id(own)]: 30 }, { [id(theirs)]: 30 }]);
    expect(await prisma.work_order_close_adjustment.count({ where: { lot_id: { in: [own.lotId, theirs.lotId] } } })).toBe(0);
    await scan(other, theirs, 30).expect(201);
  });

  it('사람이 이관한 봉지는 받은 W/O 만 투입한다 — 보낸 W/O 는 거절하고, 일부만 넘겼으면 남은 양은 투입한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const [whole, part] = [await fx.issuedLot(mine, 25, AT(0)), await fx.issuedLot(mine, 25, AT(0))] as [Lot, Lot];
    await transfer(mine, other, whole, 25);
    await transfer(mine, other, part, 10);

    await rejected(mine, whole, await heldBy(other));
    await scan(other, whole, 25).expect(201);
    await rejected(mine, whole, /이미 쓴 자재/);
    await scan(mine, part, 15).expect(201);
    expect([await held(mine), await held(other)]).toEqual([{ [id(part)]: 15 }, { [id(whole)]: 25, [id(part)]: 10 }]);
  });

  it('모두 반납한 봉지는 다시 출고해야 받는다', async () => {
    const mine = await workOrder();
    const bag = await fx.issuedLot(mine, 10, AT(0)) as Lot;
    await fx.returnLot(bag.lotId, 10).expect(201);
    await rejected(mine, bag, NOT_ISSUED);
    expect(await fx.onHand(bag.lotId)).toBe(10);
  });

  it('일부 반납한 봉지는 남은 양까지만 받는다 — 생산 창고에 그 봉지가 없으면 지금처럼 투입만 적는다', async () => {
    const mine = await workOrder();
    const bag = await fx.issuedLot(mine, 25, AT(0)) as Lot;
    await fx.returnLot(bag.lotId, 10).expect(201);
    expect(await check(mine, bag)).toMatchObject({ accepted: true, remainingQty: 15 });
    expect((await scan(mine, bag, 16).expect(400)).body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID', message: OVER_ISSUED });
    await scan(mine, bag, 15).expect(201);
    await rejected(mine, bag, OVER_ISSUED);
    expect(await fx.onHand(bag.lotId)).toBe(10);

    await prisma.inventory_balance.updateMany({ where: { lot_id: bag.lotId }, data: { on_hand_qty: 0 } });
    await scan(mine, bag, 5).expect(201);
  });

  it('자재 창고 봉지 · 보류한 봉지 · 남은 것이 없는 봉지 · 다른 W/O 가 썼거나 쓴 것을 알 수 없는 봉지는 저마다의 문구로 거절한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const material = await prisma.warehouse.create({ data: {
      plant_id: fx.wip.ids.plant, business_unit_id: fx.wip.ids.unit, warehouse_code: `${fx.prefix}-M`, warehouse_name: '자재창고', warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION',
    } });
    const shelf = await prisma.location.create({ data: { warehouse_id: material.warehouse_id, location_code: `${fx.prefix}-M-1`, location_name: '선반', location_type_code: 'BIN' } });
    const inMaterial = await fx.materialLot();
    await fx.stock(inMaterial.lotId, 10, shelf.location_id);
    await rejected(mine, inMaterial, /생산 창고로 옮기지 않은/);

    const onHold = await stocked(10);
    const { app_user_id: heldByUser } = await prisma.app_user.findFirstOrThrow();
    await prisma.lot_hold.create({ data: { lot_id: onHold.lotId, held_by: heldByUser, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date(AT(0)) } });
    await rejected(mine, onHold, /투입할 수 없는 상태/);
    await rejected(mine, await fx.materialLot(), /남은 수량이 없는/);

    const used = await fx.issuedLot(other, 10, AT(0)) as Lot;
    await scan(other, used).expect(201);
    await rejected(mine, used, /이미 쓴 자재/);
    const noScan = (await fx.released('abc1_20', 10, 1)).workOrderId;
    await rejected(mine, await fx.issuedLot(noScan, 10, AT(0)) as Lot, /이미 쓴 자재/);
    const left = await fx.issuedLot(other, 10, AT(0)) as Lot;
    await fx.markFinalized(other);
    await rejected(mine, left, /이미 쓴 자재/);
  });

  it('판정한 뒤 저장하기 전에 봉지가 이관되면 거절한다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const bag = await fx.issuedLot(mine, 10, AT(0)) as Lot;
    let answered = false;
    let scanning: Promise<request.Response> | null = null;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${bag.lotId} FOR UPDATE`;
      scanning = scan(mine, bag, 10).then((response) => { answered = true; return response; });
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(answered).toBe(false);
      await tx.work_order_close_adjustment.create({ data: {
        work_order_id: mine, to_work_order_id: other, kind_code: 'TRANSFER', item_id: bag.itemId, lot_id: bag.lotId, qty: 10, uom_id: fx.uom,
        created_by: (await tx.app_user.findFirstOrThrow()).app_user_id,
      } });
    });
    const response = await (scanning as unknown as Promise<request.Response>);
    expect([response.status, response.body.errors[0].message]).toEqual([400, await heldBy(other)]);
    expect(await inputs(mine)).toBe(0);
  });

  it('작업 시작 한 개분 — 출고와 이관으로 자재 부족이 풀린다', async () => {
    const [from, to] = [await workOrder(), await workOrder()];
    const shortage = async (workOrderId: bigint) => (await fx.http().get(`/api/production/work-orders/${workOrderId}/result-check`)
      .query({ goodQty: 1, purpose: 'START' }).set('Cookie', fx.cookie).expect(200)).body.materialShortage;
    expect(await shortage(from)).toBeNull();
    const where = { process_id: fx.wip.ids.p10 };
    await prisma.process.update({ where, data: { material_ready_required: true } });
    try {
      const missing = { items: [{ itemId: Number(fx.wip.ids.itemA), requiredQty: 1, heldQty: 0, shortageQty: 1 }] };
      expect(await shortage(from)).toMatchObject(missing);
      const lot = await fx.issuedLot(from, 10, AT(0)) as Lot;
      expect(await shortage(from)).toEqual({ basis: 'HELD', items: [] });
      expect(await shortage(to)).toMatchObject(missing);
      await transfer(from, to, lot, 10);
      expect(await shortage(to)).toEqual({ basis: 'HELD', items: [] });
      expect(await shortage(from)).toMatchObject(missing);
    } finally {
      await prisma.process.update({ where, data: { material_ready_required: false } });
    }
  });

  describe('2026-12-23 ~ 2027-01-01 에 자동으로 만든 기록', () => {
    it('자동으로 맞바뀐 봉지는 작업 시작이 투입으로 적지 않고 출고 요청을 채우지 않으며, 그 이관은 취소하지 못한다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const [own, theirs] = [await fx.issuedLot(mine, 30, AT(0)), await fx.issuedLot(other, 30, AT(0))] as [Lot, Lot];
      await fx.autoSwap({ workOrderId: mine, lot: own }, { workOrderId: other, lot: theirs }, 30);
      expect([await held(mine), await held(other)]).toEqual([{ [id(theirs)]: 30 }, { [id(own)]: 30 }]);
      expect(await pendingTransfers(prisma, other)).toEqual([]);
      expect((await receivedTransferQty(prisma, [mine, other])).size).toBe(0);
      await scan(other, own, 30).expect(201);

      const swap = await prisma.work_order_close_adjustment.findFirstOrThrow({ where: { work_order_id: mine, lot_id: own.lotId } });
      await fx.http().post(`/api/production/work-orders/${mine}/close-adjustments/${swap.work_order_close_adjustment_id}:cancel`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).expect(409);
    });

    it('자동으로 일부를 창고로 돌린 봉지도 현장 반납은 따로 센다 — 창고가 받을 때까지 최종 마감을 막고, 받은 반납은 그 W/O 에 붙는다', async () => {
      const [mine, other] = [await workOrder(), await workOrder()];
      const [own, used] = [await fx.issuedLot(mine, 50, AT(0)), await fx.issuedLot(mine, 20, AT(0))] as [Lot, Lot];
      const consumptionId = BigInt((await scan(mine, used, 20).expect(201)).body.materialConsumptionId as number);
      await fx.returnLot(own.lotId, 20, AT(5)).expect(201);
      await prisma.material_return.updateMany({ where: { material_return_line: { some: { lot_id: own.lotId } } }, data: { auto_consumption_id: consumptionId } });
      await transfer(mine, other, own, 10);
      const state = async () => {
        const { body } = await fx.preview(mine).expect(200);
        const row = (body.lots as { lotId: number; returnedQty: number; remainingQty: number }[]).find((lot) => lot.lotId === Number(own.lotId));
        return { waiting: body.returnNotReceivedLotNos as string[], returned: row?.returnedQty, remaining: row?.remainingQty };
      };

      // 가진 40 가운데 20 은 이미 창고로 돌아갔다 — 라인에 남은 20 보다 많이 반납할 수 없다.
      await adjust(mine, { kind: 'FIELD_RETURN', lotId: Number(own.lotId), qty: 21 }).expect(409);
      await adjust(mine, { kind: 'FIELD_RETURN', lotId: Number(own.lotId), qty: 5 }).expect(201);
      expect(await state()).toEqual({ waiting: [own.lotNo], returned: 25, remaining: 15 });
      // W/O 를 고르지 않고 받은 반납 — 이관받은 W/O 가 아니라 현장 반납을 적은 W/O 의 것이다.
      await fx.returnLot(own.lotId, 5, AT(6)).expect(201);
      expect(await state()).toEqual({ waiting: [], returned: 25, remaining: 15 });
    });
  });
});
