/**
 * 투입 미리 판정(사용자 결정 2026-12-16) — `GET /production/work-orders/{workOrderId}/input-check` 가 투입 등록과 같은 판정을
 * 수량 없이 낸다. 거절은 등록의 400 첫 오류와 같아야 한다 — 시험마다 같은 LOT 을 등록에도 보내 견준다.
 * 픽스처: X(공정 x_10 · BOM 자재 A) · ABC(abc1_10 → abc1_20 · 공정 20 은 투입 스캔 끔) · 자재 B 는 X 의 BOM 에 없다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };

describe('투입 미리 판정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `ICK${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const check = (workOrderId: bigint, lotId: bigint | number) =>
    fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lotId) }).set('Cookie', fx.cookie);
  const consumptions = (workOrderId: bigint) => prisma.material_consumption.count({ where: { work_order_id: workOrderId } });
  const validate = contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/input-check');

  /** 미리 판정이 거절하고, 그 코드·칸·문구가 등록의 첫 오류와 같다. */
  async function rejected(workOrderId: bigint, lot: Lot) {
    const before = await consumptions(workOrderId);
    const { body } = await check(workOrderId, lot.lotId).expect(200);
    expect(validate(body)).toBe(true);
    const posted = await fx.wip.consumeOnly(workOrderId, lot, 1, AT(5)).expect(400);
    const { code, field, message } = posted.body.errors[0];
    expect(body).toEqual({ accepted: false, code, field, message });
    expect(await consumptions(workOrderId)).toBe(before);
    return body as { code: string; field: string; message: string };
  }
  /** 미리 판정이 받고 아무것도 남기지 않으며, 등록도 받는다. */
  async function accepted(workOrderId: bigint, lot: Lot) {
    const before = await consumptions(workOrderId);
    const { body } = await check(workOrderId, lot.lotId).expect(200);
    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({ accepted: true });
    expect(await consumptions(workOrderId)).toBe(before);
    await fx.wip.consumeOnly(workOrderId, lot, 1, AT(5)).expect(201);
  }
  const xWorkOrder = async () => (await fx.released('x_10', 100, 1)).workOrderId;
  /** 공정 하나가 만든 반제품 LOT. */
  async function wipLot(operation: 'abc1_10' | 'oth_10'): Promise<Lot> {
    const { workOrderId, slots } = await fx.released(operation, 10, 1);
    await fx.result(workOrderId, slots[0].lot_id, 10, AT(1)).expect(201);
    return { lotId: slots[0].lot_id, itemId: (await prisma.lot.findUniqueOrThrow({ where: { lot_id: slots[0].lot_id } })).item_id };
  }

  it('BOM 에 없는 품목은 이 W/O 로 출고됐어도 거절한다 · Accept-Language 가 vi 면 문구만 베트남어다', async () => {
    const workOrderId = await xWorkOrder();
    const lot = await fx.issuedLot(workOrderId, 10, AT(0), 'B');

    expect(await rejected(workOrderId, lot)).toMatchObject({ field: 'itemId', code: 'INVALID', message: '자재 명세에 없는 품목입니다.' });

    const vi = await check(workOrderId, lot.lotId).set('Accept-Language', 'vi').expect(200);
    expect(vi.body).toMatchObject({ accepted: false, field: 'itemId', code: 'INVALID' });
    expect(vi.body.message).not.toMatch(/[가-힣]/);
  });

  it('이 W/O 로 출고된 BOM 자재와 그 재생재를 받는다 · 출고 안 된 LOT 과 정상이 아닌 LOT 은 거절한다', async () => {
    const workOrderId = await xWorkOrder();
    const issued = await fx.issuedLot(workOrderId, 10, AT(0));
    await accepted(workOrderId, issued);

    const a = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    const regrind = await prisma.item.create({ data: {
      item_code: `${a.item_code}S`, item_name: '재생재', item_type_code: 'RAW_MATERIAL', base_uom_id: fx.uom, lot_controlled: true,
    } });
    const regrindLot = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-R1`, item_id: regrind.item_id, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: 100, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.issue(regrindLot.lot_id, 10, workOrderId, AT(0));
    await accepted(workOrderId, { lotId: regrindLot.lot_id, itemId: regrind.item_id });

    expect(await rejected(workOrderId, await fx.materialLot())).toMatchObject({ field: 'lotId' });
    await prisma.lot.update({ where: { lot_id: issued.lotId }, data: { status_code: 'DEFECTIVE' } });
    expect(await rejected(workOrderId, issued)).toMatchObject({ field: 'lotId', message: '투입할 수 없는 상태의 LOT 입니다.' });
  });

  it('다른 W/O 에서 넘겨받은 LOT 을 받는다', async () => {
    const [from, to] = [await xWorkOrder(), await xWorkOrder()];
    const lot = await fx.issuedLot(from, 10, AT(0));
    await fx.http().post(`/api/production/work-orders/${from}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(lot.lotId), qty: 5, toWorkOrderId: Number(to) }).expect(201);
    await accepted(to, lot);
  });

  it('반제품은 바로 앞 공정 것만 받는다 · 투입 스캔을 끈 공정은 자재 LOT 을 거절한다', async () => {
    const { workOrderId } = await fx.released('abc1_20', 10, 1);
    await accepted(workOrderId, await wipLot('abc1_10'));
    expect(await rejected(workOrderId, await wipLot('oth_10'))).toMatchObject({ field: 'lotId', message: '다른 품목의 반제품입니다.' });
    expect(await rejected((await fx.released('abc1_10', 10, 1)).workOrderId, await wipLot('abc1_10')))
      .toMatchObject({ field: 'lotId', message: '이 W/O 의 앞 공정 반제품이 아닙니다.' });
    expect(await rejected(workOrderId, await fx.issuedLot(workOrderId, 10, AT(0)))).toMatchObject({ field: 'workOrderId', code: 'STATE_LOCKED' });
  });

  it('취소된 W/O 는 출고된 BOM 자재도 거절한다 · 베트남어 문구도 있다', async () => {
    const workOrderId = await xWorkOrder();
    const lot = await fx.issuedLot(workOrderId, 10, AT(0));
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CANCELLED' } });

    expect(await rejected(workOrderId, lot)).toMatchObject({
      field: 'workOrderId', code: 'STATE_LOCKED', message: '취소된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.',
    });
    const vi = await check(workOrderId, lot.lotId).set('Accept-Language', 'vi').expect(200);
    expect(vi.body.message).not.toMatch(/[가-힣]/);
  });

  it('최종 마감된 W/O 는 거절한다 · 없는 W/O 는 404 · 없는 LOT 은 거절 · lotId 가 없으면 400', async () => {
    const workOrderId = await xWorkOrder();
    const lot = await fx.issuedLot(workOrderId, 10, AT(0));
    await fx.markFinalized(workOrderId);
    expect(await rejected(workOrderId, lot)).toMatchObject({ field: 'workOrderId', code: 'STATE_LOCKED' });

    await check(999_999_999n, lot.lotId).expect(404);
    expect((await check(await xWorkOrder(), 999_999_999).expect(200)).body).toMatchObject({ accepted: false, field: 'lotId', message: '없는 LOT 입니다.' });
    await fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).set('Cookie', fx.cookie).expect(400);
  });

  it('일부 투입한 공정 반제품 LOT 은 줄어든 남은 수량을 준다 — 등록이 409 로 견주는 값이다', async () => {
    const { workOrderId } = await fx.released('abc1_20', 10, 1);
    const lot = await wipLot('abc1_10');
    const remaining = async () => (await check(workOrderId, lot.lotId).expect(200)).body;
    expect(await remaining()).toEqual({ accepted: true, remainingQty: 10, uomCode: expect.any(String) });

    await fx.wip.consumeOnly(workOrderId, lot, 4, AT(5)).expect(201);
    expect(await remaining()).toMatchObject({ accepted: true, remainingQty: 6 });
    await fx.wip.consumeOnly(workOrderId, lot, 7, AT(5)).expect(409);
    await fx.wip.consumeOnly(workOrderId, lot, 6, AT(5)).expect(201);
    expect(await remaining()).toMatchObject({ accepted: true, remainingQty: 0 });
  });

  it('「자재 투입」이 켜진 POP 만 부른다 · 다른 공장 LOT 은 401 · 투입 권한 없는 계정은 403', async () => {
    const workOrderId = await xWorkOrder();
    const lot = await fx.issuedLot(workOrderId, 10, AT(0));
    const path = `/api/production/work-orders/${workOrderId}/input-check`;
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    const asInput = (query: Record<string, number>) => fx.asPop(fx.http().get(path).query(query), input);
    expect((await asInput({ lotId: Number(lot.lotId) }).expect(200)).body).toMatchObject({ accepted: true, remainingQty: 10 });
    await asInput({}).expect(400);

    const start = await fx.pop(`S-${fx.wip.next()}`, { can_start_work: true, can_input_material: false });
    await fx.asPop(fx.http().get(path).query({ lotId: Number(lot.lotId) }), start).expect(401);

    const home = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.wip.ids.plant } });
    const plant = await prisma.plant.create({ data: {
      legal_entity_id: home.legal_entity_id, plant_code: `${fx.prefix}-P2`, plant_name: '다른 공장', timezone_code: home.timezone_code,
    } });
    const foreign = await fx.materialLot();
    await prisma.lot.update({ where: { lot_id: foreign.lotId }, data: { plant_id: plant.plant_id } });
    await asInput({ lotId: Number(foreign.lotId) }).expect(401);

    await fx.http().get(path).query({ lotId: Number(lot.lotId) }).set('Cookie', fx.plainCookie).expect(403);
  });

  it('재공에 남은 생산 LOT 은 출고 없이 받고 남은 양이 재공 재고다 · 재공에 없으면 거절한다', async () => {
    const place = await ensureInProcessWarehouse(prisma, fx.wip);
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: fx.wip.ids.itemX } });
    const made = await inProcessWorkOrder(prisma, fx.wip, place, 10, 10);
    await fx.result(made.workOrderId, made.lots[0].lot_id, 10, AT(1)).expect(201);
    const { workOrderId } = await fx.released('q_10', 10, 1);
    const lot = { lotId: made.lots[0].lot_id, itemId: fx.wip.ids.itemX };
    expect((await check(workOrderId, lot.lotId).expect(200)).body).toMatchObject({ accepted: true, remainingQty: 10, uomCode: expect.any(String) });
    await accepted(workOrderId, lot);
    expect((await check(workOrderId, lot.lotId).expect(200)).body).toMatchObject({ accepted: true, remainingQty: 9 });

    const issuedTo = (await fx.released('q_10', 10, 1)).workOrderId;
    await fx.issue(lot.lotId, 4, issuedTo, AT(2));
    await fx.wip.consumeOnly(issuedTo, lot, 3, AT(5)).expect(201);
    expect((await check(issuedTo, lot.lotId).expect(200)).body).toMatchObject({ accepted: true, remainingQty: 1 });
    await prisma.inventory_balance.updateMany({ where: { lot_id: lot.lotId }, data: { on_hand_qty: 0 } });
    expect((await rejected(workOrderId, lot)).message).toContain('재공에 남은 수량이 없습니다');
  });
});
