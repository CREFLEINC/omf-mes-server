/**
 * W/O 상세의 같은 설비 앞 작업 금형(previousMoldId · 사용자 결정 2026-12-17) — POP 이 계획 금형과 같으면 금형 스캔을 건너뛴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const DETAIL = 'GET /production/work-orders/{workOrderId}';

describe('W/O 상세 — 같은 설비 앞 작업 금형 (e2e)', () => {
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
    fx = new FinalCloseFixture(app, prisma, 'PMOLD17');
    await fx.setup();
    pop = await fx.pop(`PM-${fx.wip.next()}`, { can_start_work: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const code = () => `PM-${randomUUID().slice(0, 8)}`;
  const equipment = async () => (await prisma.equipment.create({ data: {
    plant_id: fx.wip.ids.plant, equipment_code: code(), equipment_name: '사출기', equipment_type_code: 'MACHINE', status_code: 'IN_SERVICE',
  } })).equipment_id;
  const mold = async () => (await prisma.mold.create({ data: {
    plant_id: fx.wip.ids.plant, mold_code: code(), mold_name: '금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD',
    pm_trigger_type_code: 'SHOT', guaranteed_shot_count: 100n, current_shot_count: 0n,
  } })).mold_id;
  /** 계획 설비가 `equipmentId` 인 배포 W/O. */
  const planned = async (equipmentId: bigint | null) => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'RELEASED', planned_equipment_id: equipmentId } });
    return workOrderId;
  };
  const start = (workOrderId: bigint, equipmentId: bigint, moldId: bigint | null, startedAt: string) =>
    fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), pop)
      .send({ workOrderId: Number(workOrderId), equipmentId: Number(equipmentId), ...(moldId === null ? {} : { moldId: Number(moldId) }), startedAt })
      .expect(201);
  const previousMold = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, DETAIL)(response.body)).toBe(true);
    return response.body.previousMoldId as number | null;
  };

  it('계획 설비에서 다른 W/O 가 가장 최근에 쓴 금형을 싣는다 — 자기 세션·다른 설비는 보지 않고, 앞 세션에 금형이 없으면 null', async () => {
    const [machine, other] = [await equipment(), await equipment()];
    const [m1, m2] = [await mold(), await mold()];
    const target = await planned(machine);
    expect(await previousMold(target)).toBeNull();

    await start(await planned(machine), machine, m1, '2026-11-30T01:00:00.000Z');
    await start(await planned(other), other, m2, '2026-11-30T02:00:00.000Z');
    expect(await previousMold(target)).toBe(Number(m1));

    // 자기 세션은 앞 작업이 아니다.
    await start(target, machine, m2, '2026-11-30T03:00:00.000Z');
    expect(await previousMold(target)).toBe(Number(m1));

    await start(await planned(machine), machine, null, '2026-11-30T04:00:00.000Z');
    expect(await previousMold(target)).toBeNull();
  });

  it('계획 설비가 없으면 null', async () => {
    expect(await previousMold(await planned(null))).toBeNull();
  });
});
