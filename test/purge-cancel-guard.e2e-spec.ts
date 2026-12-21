/**
 * 퍼지가 남은 채로 하는 취소(결함 10 · 사용자 결정 2026-12-22) — 퍼지는 실제로 버린 자재라 다른 취소가 함께 지우지 않는다.
 * 전에는 작업 시작 취소가 퍼지가 가리키는 세션을 못 지워 「참조하는 대상이 없습니다」로 막혔고(퍼지를 취소해도 같았다),
 * W/O 취소는 퍼지를 보지 않아 버린 양이 최종 마감 없이 장부에 남았다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-12-21T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('퍼지가 남은 채로 하는 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PRGC', ['P-02-04', 'W-02-06']);
    await fx.setup();
    pop = await fx.pop(`PRGC-${fx.wip.next()}`, { can_start_work: true, can_input_material: true, can_input_result: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 배포만 한 W/O(시작 전) 와 그 W/O 로 출고한 자재 LOT. */
  async function releasedWithLot() {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'RELEASED' } });
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    return { workOrderId, lot };
  }
  const popPost = (path: string) => fx.asPop(fx.http().post(`/api/production/${path}`).set('Idempotency-Key', randomUUID()), pop);
  const start = async (workOrderId: bigint) =>
    BigInt((await popPost('work-sessions').send({ workOrderId: Number(workOrderId), startedAt: AT(1) }).expect(201)).body.workSessionId);
  const purge = (workOrderId: bigint, lotId: bigint, workSessionId?: bigint) => popPost('purges').send({
    workOrderId: Number(workOrderId), lotId: Number(lotId), purgeQty: 5, uomId: Number(fx.uom), reasonCode: 'COLOR_CHANGE', occurredAt: AT(2),
    ...(workSessionId === undefined ? {} : { workSessionId: Number(workSessionId) }),
  });
  const cancelPurge = (purgeId: number) => popPost(`purges/${purgeId}:cancel`).send().expect(200);
  const cancelStart = (workSessionId: bigint) => popPost(`work-sessions/${workSessionId}:cancel-start`).send();
  const cancelWorkOrder = async (workOrderId: bigint, expected: number) => {
    const { version_no } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version_no)).send({ reasonCode: 'PLAN_CHANGE' }).expect(expected);
  };
  const status = async (workOrderId: bigint) => (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code;

  it('퍼지가 있으면 작업 시작 취소가 400 「퍼지 기록이 있어…」이고 작업·W/O 가 그대로 남는다', async () => {
    const { workOrderId, lot } = await releasedWithLot();
    const sessionId = await start(workOrderId);
    await purge(workOrderId, lot.lotId, sessionId).expect(201);

    const { body } = await cancelStart(sessionId).expect(400);

    expect(body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: '퍼지 기록이 있어 시작을 취소할 수 없습니다. 퍼지를 먼저 취소하세요.' });
    expect(await prisma.work_session.count({ where: { work_session_id: sessionId } })).toBe(1);
    expect(await status(workOrderId)).toBe('IN_PROGRESS');
  });

  it('퍼지를 취소한 뒤에는 작업 시작 취소가 되고, 퍼지의 작업 연결이 비워진다', async () => {
    const { workOrderId, lot } = await releasedWithLot();
    const sessionId = await start(workOrderId);
    const purged = await purge(workOrderId, lot.lotId, sessionId).expect(201);
    await cancelPurge(purged.body.purgeId);

    await cancelStart(sessionId).expect(204);

    expect(await prisma.work_session.count({ where: { work_session_id: sessionId } })).toBe(0);
    expect(await status(workOrderId)).toBe('RELEASED');
    expect(await prisma.material_purge.findUniqueOrThrow({ where: { material_purge_id: BigInt(purged.body.purgeId) } }))
      .toMatchObject({ work_session_id: null, cancelled_at: expect.any(Date) });
  });

  it('살아 있는 퍼지가 있으면 관리웹 W/O 취소가 400 이고, 퍼지를 취소하면 W/O 취소가 된다', async () => {
    const { workOrderId, lot } = await releasedWithLot();
    const purged = await purge(workOrderId, lot.lotId).expect(201);

    const { body } = await cancelWorkOrder(workOrderId, 400);

    expect(body.errors[0]).toMatchObject({
      scope: 'screen', code: 'STATE_LOCKED',
      message: '퍼지 기록이 있어 작업지시를 취소할 수 없습니다. 잘못 넣은 퍼지면 취소하고, 실제로 버렸으면 마감으로 끝내세요.',
    });
    expect(await status(workOrderId)).toBe('RELEASED');
    await cancelPurge(purged.body.purgeId);
    await cancelWorkOrder(workOrderId, 200);
    expect(await status(workOrderId)).toBe('CANCELLED');
  });

  it('취소된 W/O 에는 퍼지를 적을 수 없다 — POP 단말은 입구에서 이미 막히고, 관리웹 경로는 400', async () => {
    const { workOrderId, lot } = await releasedWithLot();
    await cancelWorkOrder(workOrderId, 200);
    await purge(workOrderId, lot.lotId).expect(401);

    const { body } = await fx.http().post('/api/production/purges').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.wip.workerNo).send({
        workOrderId: Number(workOrderId), lotId: Number(lot.lotId), purgeQty: 5, uomId: Number(fx.uom), reasonCode: 'COLOR_CHANGE', occurredAt: AT(2),
      }).expect(400);

    expect(body.errors[0]).toMatchObject({ field: 'workOrderId', code: 'STATE_LOCKED', message: '취소된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.' });
    expect(await prisma.material_purge.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });
});
