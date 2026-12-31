/**
 * 금형 확인(사용자 결정 2026-12-26) — 계획 금형을 스캔한 POP·PDA 가 열린 세션에 확인을 남겨 두 단말이 같은 상태를 본다.
 * 작업 시작이 계획 금형을 그대로 올려 `moldId` 만으로는 스캔했는지 알 수 없다 — 확인은 `moldConfirmedAt` 으로 따로 남는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MOBILE_INPUT_WAREHOUSE_MESSAGE } from '../src/auth/terminal-mobile-input-scope';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
const valid = contractValidator('production-02생산실행.json', 'POST /production/work-sessions/{workSessionId}:confirm-mold');

describe('작업 세션 금형 확인 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  /** 세션을 연 POP(작업 시작만) · 투입 POP · 생산 창고 PDA · 자재 창고 PDA · 다른 공장 PDA. */
  let starter: PopTerminal, feeder: PopTerminal, pda: PopTerminal, pdaMaterial: PopTerminal, pdaOtherPlant: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `MCF${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();

    const { plant, unit } = fx.wip.ids;
    const home = await prisma.plant.findUniqueOrThrow({ where: { plant_id: plant } });
    const otherPlant = await prisma.plant.create({ data: {
      legal_entity_id: home.legal_entity_id, plant_code: `${fx.prefix}-P2`, plant_name: '다른 공장', timezone_code: home.timezone_code,
    } });
    const warehouse = async (code: string, type: string, plantId: bigint) => (await prisma.warehouse.create({ data: {
      plant_id: plantId, business_unit_id: unit, warehouse_code: `${fx.prefix}-${code}`, warehouse_name: `${fx.prefix} 창고 ${code}`,
      warehouse_type_code: type, management_level_code: 'LOCATION',
    } })).warehouse_id;
    const device = async (code: string, plantId: bigint, warehouseId: bigint, workerNo = fx.wip.workerNo): Promise<PopTerminal> => {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${fx.prefix}-${fx.run}-PDA-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId,
      } });
      return {
        terminalId: terminal.terminal_id, workerNo,
        token: app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId) }),
      };
    };
    // 사번은 단말 공장의 작업자여야 한다 — 다른 공장 PDA 가 사번이 아니라 세션 범위에서 걸리는지 보려면 그 공장 작업자가 있어야 한다.
    const foreignWorker = await prisma.worker.create({ data: {
      worker_no: `${fx.prefix}-W2`, worker_name: '다른 공장 작업자', business_unit_id: unit, plant_id: otherPlant.plant_id, status_code: 'EMPLOYED',
    } });
    pda = await device('G', plant, fx.ids.g);
    pdaMaterial = await device('M', plant, await warehouse('M', 'MATERIAL', plant));
    pdaOtherPlant = await device('F', otherPlant.plant_id, await warehouse('F', 'PRODUCTION', otherPlant.plant_id), foreignWorker.worker_no);
    starter = await fx.pop('START', { can_start_work: true });
    feeder = await fx.pop('INPUT', { can_input_material: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const mold = async () => prisma.mold.create({ data: {
    plant_id: fx.wip.ids.plant, mold_code: `${fx.prefix}-${randomUUID().slice(0, 8)}`, mold_name: '금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD',
  } });
  /** 작업 중인 W/O — `starter` 가 연 세션이 있다. `planned` 가 그 W/O 의 계획 금형이고, 세션의 금형은 `sessionMoldId` 다. */
  async function working(planned: { mold_id: bigint } | null, sessionMoldId: bigint | null = planned?.mold_id ?? null) {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_mold_id: planned?.mold_id ?? null } });
    const session = await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: starter.terminalId, mold_id: sessionMoldId,
      started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    return { workOrderId, sessionId: session.work_session_id };
  }
  const confirm = (device: PopTerminal, sessionId: bigint | number, moldId: bigint, hour = 5): request.Test =>
    fx.asPop(fx.http().post(`/api/production/work-sessions/${sessionId}:confirm-mold`).set('Idempotency-Key', randomUUID()), device)
      .send({ moldId: Number(moldId), occurredAt: AT(hour) });
  const stored = (sessionId: bigint) => prisma.work_session.findUniqueOrThrow({ where: { work_session_id: sessionId } });
  const listed = async (device: PopTerminal, workOrderId: bigint) =>
    (await fx.asPop(fx.http().get('/api/production/work-sessions').query({ workOrderId: Number(workOrderId) }), device).expect(200)).body.items[0];

  it('PDA 가 계획 금형을 확인하면 세션에 확인 시각 · 단말 · 작업자가 남고, POP 이 읽는 세션에도 같은 시각이 보인다 — 세션 버전은 그대로다', async () => {
    const planned = await mold();
    const { workOrderId, sessionId } = await working(planned, null);
    const before = await listed(starter, workOrderId);
    expect(before).not.toHaveProperty('moldConfirmedAt');

    const response = await expectOnceAfterFailure(prisma, sameKey(() => confirm(pda, sessionId, planned.mold_id)), 200);
    expect(valid(response.body)).toBe(true);
    expect(response.body).toMatchObject({ moldId: Number(planned.mold_id), moldConfirmedAt: AT(5), versionNo: before.versionNo });

    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: pda.workerNo } });
    expect(await stored(sessionId)).toMatchObject({ mold_confirmed_terminal_id: pda.terminalId, mold_confirmed_worker_id: worker.worker_id });
    expect(await listed(starter, workOrderId)).toMatchObject({ moldConfirmedAt: AT(5), versionNo: before.versionNo });
  });

  it('이미 확인한 세션은 다른 단말이 뒤에 스캔해도 처음 확인이 그대로 남는다', async () => {
    const planned = await mold();
    const { sessionId } = await working(planned);
    await confirm(pda, sessionId, planned.mold_id, 5).expect(200);

    expect((await confirm(feeder, sessionId, planned.mold_id, 7).expect(200)).body.moldConfirmedAt).toBe(AT(5));
    expect((await stored(sessionId)).mold_confirmed_terminal_id).toBe(pda.terminalId);
  });

  it('계획 금형이 아닌 금형과 계획 금형이 없는 W/O 는 거절되고 확인이 남지 않는다 — 계획 금형 코드를 알린다', async () => {
    const [planned, other] = [await mold(), await mold()];
    const { sessionId } = await working(planned);

    const refused = await confirm(pda, sessionId, other.mold_id).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({
      field: 'moldId', code: 'INVALID', message: `이 작업지시의 금형이 아닙니다. 계획 금형은 ${planned.mold_code} 입니다.`,
    })]);
    const vi = await confirm(pda, sessionId, other.mold_id).set('Accept-Language', 'vi').expect(400);
    expect(vi.body.errors[0].message).toBe(`Không phải khuôn của lệnh sản xuất này. Khuôn theo kế hoạch là ${planned.mold_code}.`);
    expect((await stored(sessionId)).mold_confirmed_at).toBeNull();

    const unplanned = await working(null);
    const none = await confirm(pda, unplanned.sessionId, other.mold_id).expect(400);
    expect(none.body.errors).toEqual([expect.objectContaining({ field: 'moldId', code: 'INVALID', message: '이 작업지시에는 계획한 금형이 없습니다.' })]);
  });

  it('종료된 세션에는 확인을 남기지 못한다', async () => {
    const planned = await mold();
    const { sessionId } = await working(planned);
    await prisma.work_session.update({ where: { work_session_id: sessionId }, data: { status_code: 'ENDED', ended_at: new Date(AT(4)) } });

    expect((await confirm(pda, sessionId, planned.mold_id).expect(400)).body.errors[0].code).toBe('STATE_LOCKED');
    expect((await stored(sessionId)).mold_confirmed_at).toBeNull();
  });

  it('자재 투입을 켜지 않은 POP · 자재 창고 PDA · 다른 공장 PDA 는 확인하지 못하고, 세션을 열지 않은 투입 POP 은 확인한다', async () => {
    const planned = await mold();
    const { sessionId } = await working(planned);

    await confirm(starter, sessionId, planned.mold_id).expect(401);
    expect((await confirm(pdaMaterial, sessionId, planned.mold_id).expect(401)).body.errors[0].message).toBe(MOBILE_INPUT_WAREHOUSE_MESSAGE);
    await confirm(pdaOtherPlant, sessionId, planned.mold_id).expect(401);
    await confirm(pda, 999_999_999, planned.mold_id).expect(401);
    expect((await stored(sessionId)).mold_confirmed_at).toBeNull();

    expect((await confirm(feeder, sessionId, planned.mold_id).expect(200)).body.moldConfirmedAt).toBe(AT(5));
  });
});
