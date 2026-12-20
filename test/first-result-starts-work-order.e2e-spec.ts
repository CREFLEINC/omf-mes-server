/**
 * 작업 시작 없이 올린 첫 실적(관리웹 수동 · 재작업)이 배포 W/O 를 진행 중으로 옮긴다(사용자 결정 2026-12-20) — 배포 상태로는 마감할 수 없다.
 * 취소·편성 수정·계획 밀기가 이 W/O 를 어떻게 막는지는 `work-order-cancel-guard` · `planning-unconfirm-released` · `lot-oqc-rework` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture } from './support/wip-lot-fixture';

describe('첫 실적이 배포 W/O 를 진행 중으로 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'FSTRES');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const stateOf = async (workOrderId: bigint) => {
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return [row.status_code, row.version_no] as const;
  };

  it('첫 실적이 진행 중으로 옮기고 버전을 한 번만 올리며, 작업 시작 없이도 마감된다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10);
    const [, version] = await stateOf(workOrderId);

    await fx.result(workOrderId, lots[0].lot_id, 6, '2026-11-25T03:00:00.000Z').expect(201);
    expect(await stateOf(workOrderId)).toEqual(['IN_PROGRESS', version + 1]);
    await fx.result(workOrderId, lots[0].lot_id, 4, '2026-11-25T04:00:00.000Z').expect(201);
    expect(await stateOf(workOrderId)).toEqual(['IN_PROGRESS', version + 1]);

    await fx.http().post(`/api/production/work-orders/${workOrderId}:close`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(version + 1)).send({}).expect(200);
    expect((await stateOf(workOrderId))[0]).toBe('CLOSED');
  });

  it('추적 시스템 연동 W/O 는 배포 상태 그대로다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10);
    const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    const before = await stateOf(workOrderId);
    await prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: true } });
    try {
      await fx.result(workOrderId, lots[0].lot_id, 6, '2026-11-25T03:00:00.000Z').expect(201);
      expect(await stateOf(workOrderId)).toEqual(before);
    } finally {
      await prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: false } });
    }
  });
});
