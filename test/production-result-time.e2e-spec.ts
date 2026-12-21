/**
 * 실적 시각(결함 12 · 사용자 결정 2026-12-21) — 전에는 2099년 실적도, W/O 배포 전·작업 시작 전 시각도 받아 일별 실적·실적 번호·
 * 재공 업무일이 엉뚱한 날로 잡혔다. 지금보다 5분 넘게 늦거나 배포·작업 시작보다 5분 넘게 이르면 400 이고, 늦게 보낸 지난 시각
 * (오프라인으로 쌓였다가 올라온 실적)은 받는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const MINUTE = 60_000;
const RELEASED_AT = new Date('2026-12-01T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('실적 시각 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RESTIME');
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  const record = (workOrderId: bigint, lotId: bigint, occurredAt: string, extra: object = {}) => fx.http()
    .post('/api/production/production-results')
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
    .send({
      workOrderId: Number(workOrderId), uomId: Number(fx.uom), resultSourceCode: 'MANUAL', occurredAt, goodQty: 1,
      lotAllocations: [{ lotId: Number(lotId), allocatedQty: 1 }], ...extra,
    });
  const results = (workOrderId: bigint) => prisma.production_result.count({ where: { work_order_id: workOrderId } });
  const rangeError = (message: string) => [expect.objectContaining({ field: 'occurredAt', code: 'RANGE', message })];

  async function released(): Promise<{ workOrderId: bigint; lotId: bigint }> {
    const { workOrderId, slots } = await fx.released('x_10', 10, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { released_at: RELEASED_AT } });
    return { workOrderId, lotId: slots[0].lot_id };
  }

  it('지금보다 5분 넘게 늦은 시각은 400 이고 실적이 남지 않는다 — 시계 차이 안(3분)은 받는다', async () => {
    const { workOrderId, lotId } = await released();

    for (const at of ['2099-01-01T00:00:00.000Z', iso(Date.now() + 10 * MINUTE)]) {
      const rejected = await record(workOrderId, lotId, at).expect(400);
      expect(rejected.body.errors).toEqual(rangeError('실적 시각이 현재 시각보다 늦을 수 없습니다. 기기 시계를 확인하세요.'));
    }

    expect(await results(workOrderId)).toBe(0);
    await record(workOrderId, lotId, iso(Date.now() + 3 * MINUTE)).expect(201);
  });

  it('W/O 배포 시각보다 5분 넘게 이른 시각은 400 이다 — 배포 뒤의 지난 시각(늦게 올라온 실적)은 받는다', async () => {
    const { workOrderId, lotId } = await released();

    for (const at of ['2020-01-01T00:00:00.000Z', iso(RELEASED_AT.getTime() - 10 * MINUTE)]) {
      const rejected = await record(workOrderId, lotId, at).expect(400);
      expect(rejected.body.errors).toEqual(rangeError('실적 시각은 W/O 배포 시각보다 앞설 수 없습니다. 기기 시계를 확인하세요.'));
    }

    expect(await results(workOrderId)).toBe(0);
    await record(workOrderId, lotId, iso(RELEASED_AT.getTime() - 3 * MINUTE)).expect(201);
    await record(workOrderId, lotId, '2026-12-10T02:00:00.000Z').expect(201);
    expect(await results(workOrderId)).toBe(2);
  });

  it('작업 시작(workSessionId)을 실으면 그 시작 시각보다 5분 넘게 이른 시각도 400 이다', async () => {
    const { workOrderId, lotId } = await released();
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `RESTIME-${randomUUID().slice(0, 8)}`, plant_id: fx.wip.ids.plant, terminal_type_code: 'POP', status_code: 'RUNNING',
    } });
    const session = await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: terminal.terminal_id, started_at: new Date('2026-12-10T01:00:00.000Z'),
      status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    const withSession = { workSessionId: Number(session.work_session_id) };

    const rejected = await record(workOrderId, lotId, '2026-12-10T00:30:00.000Z', withSession).expect(400);

    expect(rejected.body.errors).toEqual(rangeError('실적 시각은 작업 시작 시각보다 앞설 수 없습니다. 기기 시계를 확인하세요.'));
    expect(await results(workOrderId)).toBe(0);
    // 작업 시작을 싣지 않은 실적은 배포 시각만 본다.
    await record(workOrderId, lotId, '2026-12-10T00:30:00.000Z').expect(201);
    await record(workOrderId, lotId, '2026-12-10T02:00:00.000Z', withSession).expect(201);
  });
});
