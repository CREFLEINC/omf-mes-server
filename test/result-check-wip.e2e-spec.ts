/**
 * 실적 저장 전 확인의 반제품 셈(결함 9 · 사용자 결정 2026-12-22) — 저장하면 실적 합이 이 W/O 에 투입한 앞 공정 반제품보다 많아지는지.
 * 모자라면 POP 이 저장하지 않는다. 셈은 최종 마감 반제품 대조와 같다(실적 합 = 양품 + 불량·보류·폐기·재작업).
 * 픽스처: 품목 ABC 공정 10(반제품을 만든다) → 공정 20(대조 대상).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('실적 저장 전 확인 — 반제품 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RCWIP');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const validate = contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/result-check');
  async function checked(workOrderId: bigint, query: Record<string, number>) {
    const { body } = await fx.http().get(`/api/production/work-orders/${workOrderId}/result-check`).query(query).set('Cookie', fx.cookie).expect(200);
    expect(validate(body)).toBe(true);
    return body as { wipReconcile: Record<string, number> | null };
  }

  /** 공정 20 W/O(지시 100) — 공정 10 반제품 `wip` 을 투입했다. */
  async function op20(wip: number) {
    const source = await fx.released('abc1_10', 100, 1);
    await fx.result(source.workOrderId, source.slots[0].lot_id, 100, AT(1)).expect(201);
    const { workOrderId, slots } = await fx.released('abc1_20', 100, 1);
    await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({
        workOrderId: Number(workOrderId), itemId: Number(fx.wip.ids.itemAbc), lotId: Number(source.slots[0].lot_id), inputQty: wip, uomId: Number(fx.uom),
        occurredAt: AT(2), inputPathCode: 'SCAN',
      }).expect(201);
    return { workOrderId, lotId: slots[0].lot_id };
  }

  it('반제품 50 을 투입한 W/O 에 양품 60 을 확인하면 10 이 모자라고, 아무것도 저장하지 않는다', async () => {
    const { workOrderId } = await op20(50);

    expect((await checked(workOrderId, { goodQty: 60 })).wipReconcile).toEqual({ wipInputQty: 50, producedQty: 0, projectedProducedQty: 60, shortageQty: 10 });
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });

  it('불량도 실적 합에 든다 — 지금 실적 양품 30·불량 5 에 양품 10·불량 15 를 더하면 60 이라 10 이 모자란다', async () => {
    const { workOrderId, lotId } = await op20(50);
    await fx.result(workOrderId, lotId, 30, AT(3), 5).expect(201);

    expect((await checked(workOrderId, { goodQty: 10, defectQty: 15 })).wipReconcile)
      .toEqual({ wipInputQty: 50, producedQty: 35, projectedProducedQty: 60, shortageQty: 10 });
  });

  it('정정이면 고칠 실적의 양품·불량을 빼고 새 값을 더한다 — 양품 40·불량 5 를 양품 50·불량 5 로 고치면 5 가 모자란다', async () => {
    const { workOrderId, lotId } = await op20(50);
    const saved = await fx.result(workOrderId, lotId, 40, AT(3), 5).expect(201);

    expect((await checked(workOrderId, { goodQty: 50, defectQty: 5, productionResultId: Number(saved.body.productionResultId) })).wipReconcile)
      .toEqual({ wipInputQty: 50, producedQty: 45, projectedProducedQty: 55, shortageQty: 5 });
  });

  it('반제품이 넉넉하면 모자라는 양이 0 이다 — 투입 50 에 양품 30·불량 10, 딱 맞는 50 도 0', async () => {
    const { workOrderId } = await op20(50);

    expect((await checked(workOrderId, { goodQty: 30, defectQty: 10 })).wipReconcile).toMatchObject({ projectedProducedQty: 40, shortageQty: 0 });
    expect((await checked(workOrderId, { goodQty: 30, defectQty: 20 })).wipReconcile).toMatchObject({ projectedProducedQty: 50, shortageQty: 0 });
  });

  it('반제품 대조 대상이 아니면 반제품 칸이 비어 있다 — 첫 공정 W/O · 대조 표시 없는 W/O', async () => {
    const first = await fx.released('abc1_10', 10, 1);
    const legacy = await op20(10);
    await prisma.work_order.update({ where: { work_order_id: legacy.workOrderId }, data: { wip_reconcile: false } });

    expect((await checked(first.workOrderId, { goodQty: 50 })).wipReconcile).toBeNull();
    expect((await checked(legacy.workOrderId, { goodQty: 50 })).wipReconcile).toBeNull();
  });
});
