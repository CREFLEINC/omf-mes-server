/**
 * LOT 크기 바꾸기(사용자 결정 2026-12-29) — 500개짜리로 배포했는데 작업 중에 포장 기준이 600개로 바뀌면, POP 에서 W/O 의 LOT 크기와 아직
 * 완료하지 않은 LOT 을 모두 600 으로 맞춘다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture, contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure } from './support/resend-after-failure';

const AT = '2026-11-25T03:00:00.000Z';

describe('LOT 크기 바꾸기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'RESIZELOT', ['P-02-06']);
    await fx.setup();
  }, 120_000);

  // 시험마다 같은 라인·품목이라, 앞 시험이 남긴 덜 찬 LOT 을 치운다.
  beforeEach(() => prisma.lot.updateMany({ where: { plant_id: fx.ids.plant, completed_at: null }, data: { completed_at: new Date() } }));

  afterAll(async () => {
    await app.close();
  });

  const resize = (workOrderId: bigint, lotSize: number, currentLotId: bigint | undefined, key: string = randomUUID()) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/lots:resize`).set('Cookie', fx.cookie).set('Idempotency-Key', key)
      .set('X-Worker-No', fx.workerNo).send({ lotSize, ...(currentLotId === undefined ? {} : { currentLotId: Number(currentLotId) }) });
  const sizes = async (workOrderId: bigint) => (await prisma.lot.findMany({
    where: { source_type_code: 'WORK_ORDER', source_id: workOrderId }, orderBy: { work_order_lot_seq: 'asc' },
  })).map((lot) => lot.initial_qty.toNumber());
  const audits = (id: bigint, type = 'LOT') => prisma.audit_event.findMany({ where: { target_type_code: type, target_id: id, event_type_code: 'LOT_RESIZED' } });
  const workOrder = async (workOrderId: bigint) => (await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200)).body;

  async function refused(workOrderId: bigint, lotSize: number, currentLotId: bigint | undefined, error: { field: string; code: string; message?: string }) {
    const before = [await sizes(workOrderId), (await workOrder(workOrderId)).lotSize];
    const { body } = await resize(workOrderId, lotSize, currentLotId).expect(400);
    expect(body.errors).toEqual([expect.objectContaining(error)]);
    expect([await sizes(workOrderId), (await workOrder(workOrderId)).lotSize]).toEqual(before);
  }

  async function close(workOrderId: bigint): Promise<void> {
    const { version_no: version } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:close`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version)).send({ remainderDispositionCode: 'CARRY_OVER', reasonCode: 'MATERIAL_SHORTAGE' }).expect(200);
  }

  it('완료한 LOT 은 그대로 두고 채우는 중·대기 LOT 만 바꾸며, 앞뒤 크기와 사번을 남긴다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 2000, 500);
    await fx.result(workOrderId, lots[0].lot_id, 500, AT).expect(201);
    await fx.complete(lots[0].lot_id, AT).expect(200);
    await fx.result(workOrderId, lots[1].lot_id, 200, AT).expect(201);

    const key = randomUUID();
    const { body } = await expectOnceAfterFailure(prisma, () => resize(workOrderId, 600, lots[1].lot_id, key), 200);

    const validate = contractValidator('production-02생산실행.json', 'POST /production/work-orders/{workOrderId}/lots:resize');
    expect([validate(body), validate.errors]).toEqual([true, null]);
    expect(body.items).toEqual(lots.slice(1).map((lot) => ({ lotId: Number(lot.lot_id), lotNo: lot.lot_no, initialQty: 600 })));
    expect(await sizes(workOrderId)).toEqual([500, 600, 600, 600]);
    expect(body.lotSize).toBe(600);
    expect(await workOrder(workOrderId)).toMatchObject({ orderQty: 2000, lotSize: 600 });

    // 응답을 못 받은 POP 이 같은 키로 다시 보내도 기록은 하나다.
    await resize(workOrderId, 600, lots[1].lot_id, key).expect(200);
    expect(await audits(lots[0].lot_id)).toEqual([]);
    expect(await audits(workOrderId, 'WORK_ORDER')).toEqual([expect.objectContaining({
      before_value: { lotSize: 500 }, after_value: { lotSize: 600, workerNo: fx.workerNo },
    })]);
    expect(await audits(lots[1].lot_id)).toEqual([expect.objectContaining({
      before_value: { initialQty: 500 }, after_value: { initialQty: 600, workOrderId: Number(workOrderId), workerNo: fx.workerNo }, performed_by: fx.ids.userId,
    })]);

    // 바뀐 크기로 채워 완료한다.
    await fx.result(workOrderId, lots[1].lot_id, 400, AT).expect(201);
    await fx.complete(lots[1].lot_id, AT).expect(200);
  });

  it('이어받아 채우는 앞 W/O 의 LOT 도 바꾸고, 앞 W/O 의 다른 LOT 은 그대로 둔다', async () => {
    const day = await fx.releasedWorkOrder('x_10', 1000, 500);
    await fx.result(day.workOrderId, day.lots[0].lot_id, 500, AT).expect(201);
    await fx.result(day.workOrderId, day.lots[1].lot_id, 100, AT).expect(201);
    await close(day.workOrderId);
    const night = await fx.releasedWorkOrder('x_10', 1000, 500);

    await resize(night.workOrderId, 600, day.lots[1].lot_id).expect(200);

    expect(await sizes(day.workOrderId)).toEqual([500, 600]);
    expect(await sizes(night.workOrderId)).toEqual([600, 600]);
    expect([(await workOrder(day.workOrderId)).lotSize, (await workOrder(night.workOrderId)).lotSize]).toEqual([500, 600]);
  });

  it('LOT 을 모두 완료해 현재 LOT 이 없으면 W/O 크기만 바꾸고, 현재 LOT 이 있는데 비우면 거절한다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 500, 500);
    await refused(workOrderId, 600, undefined, { field: 'currentLotId', code: 'INVALID' });
    await fx.result(workOrderId, lots[0].lot_id, 500, AT).expect(201);
    await fx.complete(lots[0].lot_id, AT).expect(200);

    expect((await resize(workOrderId, 600, undefined).expect(200)).body).toEqual({ lotSize: 600, items: [] });
    expect([await sizes(workOrderId), (await workOrder(workOrderId)).lotSize]).toEqual([[500], 600]);
  });

  it('자기 LOT 은 다 채웠어도 이어받을 앞 W/O 의 LOT 이 있으면 비울 수 없다', async () => {
    const day = await fx.releasedWorkOrder('x_10', 500, 500);
    await fx.result(day.workOrderId, day.lots[0].lot_id, 100, AT).expect(201);
    await close(day.workOrderId);
    const night = await fx.releasedWorkOrder('x_10', 500, 500);
    await fx.result(night.workOrderId, night.lots[0].lot_id, 500, AT).expect(201);
    await fx.complete(night.lots[0].lot_id, AT).expect(200);

    await refused(night.workOrderId, 600, undefined, { field: 'currentLotId', code: 'INVALID' });
  });

  it('담긴 수량보다 작거나, 0 이하이거나, 단위에 안 맞는 소수면 하나도 바꾸지 않는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 1000, 500);
    await fx.result(workOrderId, lots[0].lot_id, 300, AT).expect(201);

    await refused(workOrderId, 299, lots[0].lot_id, {
      field: 'lotSize', code: 'RANGE', message: '이미 300개가 담긴 LOT 이 있어 그보다 작게 바꿀 수 없습니다.',
    });
    await refused(workOrderId, 0, lots[0].lot_id, { field: 'lotSize', code: 'RANGE' });
    await refused(workOrderId, 600.5, lots[0].lot_id, { field: 'lotSize', code: 'RANGE' });
    await resize(workOrderId, 300, lots[0].lot_id).expect(200);
    expect(await sizes(workOrderId)).toEqual([300, 300]);
  });

  it('화면의 LOT 이 그사이 완료됐거나 이 W/O 가 담을 수 없는 LOT 이면 다시 불러오게 한다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 1000, 500);
    await fx.result(workOrderId, lots[0].lot_id, 500, AT).expect(201);
    await fx.complete(lots[0].lot_id, AT).expect(200);
    const other = await fx.releasedWorkOrder('x_10', 500, 500);

    await refused(workOrderId, 600, lots[0].lot_id, { field: 'currentLotId', code: 'INVALID' });
    await refused(workOrderId, 600, other.lots[0].lot_id, { field: 'currentLotId', code: 'INVALID' });
    expect(await sizes(other.workOrderId)).toEqual([500]);
  });

  it('배포 전·마감된 W/O 와 추적 시스템 연동 W/O 는 거절한다', async () => {
    const { work_order_id: _woId, ...draft } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: (await fx.releasedWorkOrder('x_10', 500, 500)).workOrderId } });
    const unreleased = await prisma.work_order.create({ data: {
      ...draft, operation_settings_snapshot: undefined, work_order_no: `${fx.prefix}-${fx.run}-DRAFT`, status_code: 'DRAFT', released_at: null, lot_size: null,
    } });
    await refused(unreleased.work_order_id, 600, undefined, { field: 'workOrderId', code: 'STATE_LOCKED' });

    const closed = await fx.releasedWorkOrder('x_10', 1000, 500);
    await fx.result(closed.workOrderId, closed.lots[0].lot_id, 100, AT).expect(201);
    await close(closed.workOrderId);
    await refused(closed.workOrderId, 600, closed.lots[0].lot_id, { field: 'workOrderId', code: 'STATE_LOCKED' });

    const tracked = await fx.releasedWorkOrder('x_10', 1000, 500);
    const { production_plan_id: _id, ...plan } = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: fx.ids.planX } });
    const automatic = await prisma.production_plan.create({ data: { ...plan, plan_no: `${fx.prefix}-${fx.run}-AUTO`, created_automatically: true } });
    await prisma.work_order.update({ where: { work_order_id: tracked.workOrderId }, data: { production_plan_id: automatic.production_plan_id } });
    await refused(tracked.workOrderId, 600, tracked.lots[0].lot_id, { field: 'workOrderId', code: 'STATE_LOCKED' });
  });

  it('POP 단말은 「실적 입력」이 켜져 있어야 바꾸고, 기록에 단말과 사번이 남는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 1000, 500);
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-${fx.run}-POP`, plant_id: fx.ids.plant, terminal_type_code: 'POP', status_code: 'RUNNING',
    } });
    const mapping = await prisma.terminal_process.create({ data: { terminal_id: terminal.terminal_id, process_id: fx.ids.p10, can_input_material: true } });
    const token = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.plant),
    });
    const send = () => fx.http().post(`/api/production/work-orders/${workOrderId}/lots:resize`).set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.workerNo).send({ lotSize: 600, currentLotId: Number(lots[0].lot_id) });

    expect((await send().expect(401)).body.errors[0].message).toContain('「실적 입력」');
    await prisma.terminal_process.update({ where: { terminal_process_id: mapping.terminal_process_id }, data: { can_input_result: true } });
    await send().expect(200);

    expect(await audits(lots[0].lot_id)).toEqual([expect.objectContaining({
      terminal_id: terminal.terminal_id, before_value: { initialQty: 500 }, after_value: expect.objectContaining({ initialQty: 600, workerNo: fx.workerNo }),
    })]);
  });
});
