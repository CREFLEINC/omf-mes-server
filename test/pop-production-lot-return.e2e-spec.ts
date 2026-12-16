/**
 * POP 「남은 자재」 단계의 남은 생산 LOT 되돌림(사용자 결정 2026-12-12) — 「반납 가능」 POP 이 재공에서 바로 받고 쓰지 않은 반제품을
 * 원래 창고(그 LOT 을 만든 W/O 의 생산품 입고 위치) 또는 재공으로 되돌린다. issued-lots 는 LOT 유형과 기본 도착 창고를 싣는다.
 * 바탕은 `in-process-lot-return.e2e-spec.ts` 와 같다 — Q 는 투입 스캔을 쓰고 BOM 자재가 반제품 X(개당 1)다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-11-25T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('POP 남은 생산 LOT 되돌림 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let itemX: bigint;
  let processQ: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'POPRET');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
    processQ = (await prisma.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: fx.ids.operationQ } })).process_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  type Lot = { lotId: bigint; itemId: bigint };
  /** Q W/O 가 재공에서 X 13 을 받고 실적 10 을 낸 상태 — 남는 양 3. */
  async function leftOver(): Promise<{ workOrderId: bigint; lot: Lot }> {
    const { workOrderId: maker, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, 13, 13);
    await fx.wip.result(maker, lots[0].lot_id, 13, AT(0)).expect(201);
    const lot = { lotId: lots[0].lot_id, itemId: itemX };
    const { workOrderId, slots } = await fx.released('q_10', 10, 1);
    await fx.wip.consumeOnly(workOrderId, lot, 13, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 10, AT(2)).expect(201);
    return { workOrderId, lot };
  }
  const returner = () => fx.pop(`R-${fx.wip.next()}`, { can_return_material: true }, processQ);
  const popAdjust = (pop: PopTerminal, workOrderId: bigint, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`), pop).set('Idempotency-Key', randomUUID()).send(body);
  const popCancel = (pop: PopTerminal, workOrderId: bigint, id: number) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`), pop).set('Idempotency-Key', randomUUID()).send();
  const giveBack = (lot: Lot, qty: number, destination?: 'IN_PROCESS') =>
    ({ kind: 'PRODUCTION_LOT_RETURN', lotId: Number(lot.lotId), qty, ...(destination === undefined ? {} : { destination }) });
  const issuedLots = async (workOrderId: bigint) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200)).body;
  /** 권한 `permissions` 만 가진 관리웹 계정의 세션 쿠키. */
  async function account(permissions: string[]): Promise<string> {
    const key = `${fx.prefix}-${fx.run}-A${fx.wip.next()}`;
    const user = await prisma.app_user.create({ data: { login_id: key, user_name: key, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: key, role_name: key } });
    await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
  }
  /** 이 파일에서 연 Q W/O 중 `keep` 말고는 모두 취소 — 「다음 W/O 없음」을 만든다. */
  const cancelOthers = (keep: bigint[]) => prisma.work_order.updateMany({
    where: { production_plan_id: fx.ids.planQ, work_order_id: { notIn: keep } }, data: { status_code: 'CANCELLED' },
  });
  async function stockOf(lotId: bigint): Promise<[number, number]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    const at = (locationId: bigint) => rows.filter((row) => row.location_id === locationId).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
    return [at(inProcess.locationId), at(fx.wip.ids.location)];
  }

  it('「반납 가능」 POP 이 남은 반제품을 원래 창고로 되돌리면 제품 입고 전표가 서고 재공은 그대로다', async () => {
    const { workOrderId, lot } = await leftOver();
    const pop = await returner();

    const created = await popAdjust(pop, workOrderId, giveBack(lot, 3)).expect(201);

    expect(created.body).toMatchObject({ kind: 'PRODUCTION_LOT_RETURN', qty: 3, destination: 'WAREHOUSE', terminalKindCode: 'POP', goodsReceiptNo: expect.any(String) });
    expect(await stockOf(lot.lotId)).toEqual([0, 3]);
    const row = await prisma.work_order_close_adjustment.findUniqueOrThrow({ where: { work_order_close_adjustment_id: BigInt(created.body.adjustmentId) } });
    expect([row.terminal_kind_code, row.worker_id, row.created_by]).toEqual(['POP', fx.wip.ids.workerId, null]);
    expect((await fx.preview(workOrderId).expect(200)).body.materials[0]).toMatchObject({ actualQty: 10, judgement: 'MATCH' });
  });

  it('「반납 가능」이 아닌 POP 은 403, 다른 단말이 등록한 되돌림은 취소 403 · 자기 단말 것은 취소된다', async () => {
    const { workOrderId, lot } = await leftOver();
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true }, processQ);
    await popAdjust(input, workOrderId, giveBack(lot, 1, 'IN_PROCESS')).expect(403);
    const pop = await returner();
    const other = await returner();

    const created = await popAdjust(pop, workOrderId, giveBack(lot, 2, 'IN_PROCESS')).expect(201);
    expect(await stockOf(lot.lotId)).toEqual([2, 0]);

    await popCancel(other, workOrderId, created.body.adjustmentId).expect(403);
    await popCancel(pop, workOrderId, created.body.adjustmentId).expect(200);
    expect(await stockOf(lot.lotId)).toEqual([0, 0]);
  });

  it('issued-lots 가 재공 투입 LOT 에 lotTypeCode PRODUCTION · returnWarehouse · leftoverQty(받은 양 − BOM × 실적)를 싣고, 창고에서 출고받은 반제품에는 returnWarehouse 가 없다', async () => {
    const { workOrderId, lot } = await leftOver();
    const resin = await fx.issuedLot(workOrderId, 5, AT(0), 'A');
    // 창고를 거쳐 출고받은 반제품 LOT 은 재공에서 받은 것이 아니라 되돌림 대상이 아니다 — 기본 도착 창고가 없다.
    const { workOrderId: maker, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, 4, 4);
    await fx.wip.result(maker, lots[0].lot_id, 4, AT(0)).expect(201);
    await fx.issue(lots[0].lot_id, 2, workOrderId, AT(1));

    const body = await issuedLots(workOrderId);

    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/issued-lots')(body)).toBe(true);
    const location = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.wip.ids.location }, include: { warehouse: true } });
    const semi = body.items.find((item: { lotId: number }) => item.lotId === Number(lot.lotId));
    expect(semi).toMatchObject({
      lotTypeCode: 'PRODUCTION', leftoverQty: 3, remainingQty: 13, productionLotReturnableQty: 13,
      returnWarehouse: { warehouseId: Number(location.warehouse_id), warehouseCode: location.warehouse.warehouse_code, warehouseName: location.warehouse.warehouse_name },
    });
    const material = body.items.find((item: { lotId: number }) => item.lotId === Number(resin.lotId));
    expect(material.lotTypeCode).toBe('MATERIAL');
    expect(material).not.toHaveProperty('returnWarehouse');
    const issuedSemi = body.items.find((item: { lotId: number }) => item.lotId === Number(lots[0].lot_id));
    expect(issuedSemi.lotTypeCode).toBe('PRODUCTION');
    expect(issuedSemi).not.toHaveProperty('returnWarehouse');
    expect(issuedSemi).not.toHaveProperty('productionLotReturnableQty');
    expect(material).not.toHaveProperty('returnDestinationDefault');
  });

  it('만든 W/O 에 생산품 입고 위치가 없으면 returnWarehouse 가 없고, POP 의 「재공에 둠」 되돌림은 된다', async () => {
    const { workOrderId, lot } = await leftOver();
    const source = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot.lotId } });
    await prisma.work_order.update({ where: { work_order_id: source.source_id }, data: { default_fg_location_id: null } });
    const pop = await returner();

    const semi = (await issuedLots(workOrderId)).items.find((item: { lotId: number }) => item.lotId === Number(lot.lotId));
    expect(semi).toMatchObject({ lotTypeCode: 'PRODUCTION', returnDestinationDefault: 'IN_PROCESS' });
    expect(semi).not.toHaveProperty('returnWarehouse');

    await popAdjust(pop, workOrderId, giveBack(lot, 3)).expect(400);
    await popAdjust(pop, workOrderId, giveBack(lot, 3, 'IN_PROCESS')).expect(201);
    expect(await stockOf(lot.lotId)).toEqual([3, 0]);
  });

  it('재공에서 바로 투입받은 반제품(생산 LOT) 이관은 400 이다 — 그 몫은 되돌림으로만 처리한다', async () => {
    const { workOrderId, lot } = await leftOver();
    const { workOrderId: next } = await fx.released('q_10', 10, 1);
    const pop = await returner();

    const refused = await popAdjust(pop, workOrderId, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty: 3, toWorkOrderId: Number(next) }).expect(400);

    expect(refused.body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID', message: '재공에서 바로 투입받은 반제품입니다 — 남은 양은 되돌림으로 처리하세요' });
  });

  it('P-02-16 만 있는 계정도 되돌림을 등록하고 취소한다 · 되돌린 뒤 productionLotReturnableQty·remainingQty 가 줄고 상한을 넘으면 409', async () => {
    const { workOrderId, lot } = await leftOver();
    const cookie = await account(['P-02-16']);
    const post = (body: Record<string, unknown>) => fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send(body);

    const created = await post(giveBack(lot, 3, 'IN_PROCESS')).expect(201);
    const semi = () => issuedLots(workOrderId).then((body) => body.items.find((item: { lotId: number }) => item.lotId === Number(lot.lotId)));
    expect(await semi()).toMatchObject({ productionLotReturnableQty: 10, remainingQty: 10, returnedQty: 3, leftoverQty: 0 });
    expect((await post(giveBack(lot, 11, 'IN_PROCESS')).expect(409)).body.meta).toEqual({ availableQty: 10 });
    await post({ kind: 'SCRAP', lotId: Number(lot.lotId), qty: 1, reason: '오염' }).expect(403);

    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${created.body.adjustmentId}:cancel`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
    expect(await semi()).toMatchObject({ productionLotReturnableQty: 13 });
  });

  it('returnDestinationDefault — 같은 공장에 그 반제품을 쓰는 다른 W/O 가 있으면 IN_PROCESS, 없으면 WAREHOUSE', async () => {
    const { workOrderId, lot } = await leftOver();
    const { workOrderId: next } = await fx.released('q_10', 10, 1);
    const semi = () => issuedLots(workOrderId).then((body) => body.items.find((item: { lotId: number }) => item.lotId === Number(lot.lotId)));
    expect((await semi()).returnDestinationDefault).toBe('IN_PROCESS');

    await cancelOthers([workOrderId, next]);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code).not.toBe('CANCELLED');
    await prisma.work_order.update({ where: { work_order_id: next }, data: { status_code: 'CLOSED' } });
    // 남은 것은 자기 자신(진행 중)뿐이다 — 자기 자신은 「다음 W/O」가 아니다.
    expect((await semi()).returnDestinationDefault).toBe('WAREHOUSE');
    await prisma.work_order.update({ where: { work_order_id: next }, data: { status_code: 'SUSPENDED' } });
    expect((await semi()).returnDestinationDefault).toBe('IN_PROCESS');
  });
});
