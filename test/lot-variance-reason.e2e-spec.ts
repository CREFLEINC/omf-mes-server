/**
 * LOT 미달 사유 보존(결함 14 · 사용자 결정 2026-12-21) — 전에는 LOT 미달 사유를 W/O 칸에만 적어, W/O 를 정상 마감하면(빈칸)
 * 지워지고 미달 마감이면 W/O 사유로 덮였으며 미달 LOT 이 둘이면 마지막 것만 남았다. 이제 LOT 칸이 따로 담는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = '2026-12-21T02:00:00.000Z';

describe('LOT 미달 사유 보존 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'LOTRSN', ['P-02-06']);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: object) => fx.http().post(`/api${path}`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send(body);
  const complete = (lotId: bigint, reason?: string) => post(`/trace/lots/${lotId}:complete`, {
    businessDate: '2026-12-21', occurredAt: '2026-12-21T03:00:00.000Z', ...(reason === undefined ? {} : { completionVarianceReasonCode: reason }),
  });
  const recorded = async (workOrderId: bigint, lotId: bigint, qty: number): Promise<number> =>
    (await fx.result(workOrderId, lotId, qty, AT).expect(201)).body.productionResultId as number;
  const correct = async (resultId: number, goodQty: number): Promise<number> =>
    (await post(`/production/production-results/${resultId}:correct`, { reasonCode: 'MISENTRY', goodQty }).expect(201)).body.productionResultId as number;
  const lot = (lotId: bigint) => prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { completed_at: true, completion_variance_reason_code: true } });
  const lotReason = async (lotId: bigint) => (await lot(lotId)).completion_variance_reason_code;
  const workOrderReason = async (workOrderId: bigint) =>
    (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).completion_variance_reason_code;

  it('미달로 완료한 LOT 의 사유는 W/O 를 정상 마감해도 LOT 에 남는다 — W/O 칸은 마감 창 기본값이었다가 정상 마감에 비워진다', async () => {
    const { workOrderId, slots: [short, long] } = await fx.released('x_10', 100, 2);
    await recorded(workOrderId, short.lot_id, 80);
    await prisma.lot.update({ where: { lot_id: long.lot_id }, data: { initial_qty: 120 } });
    await recorded(workOrderId, long.lot_id, 120);

    const completed = await complete(short.lot_id, 'MATERIAL_SHORTAGE').expect(200);

    expect(completed.body.completionVarianceReasonCode).toBe('MATERIAL_SHORTAGE');
    expect(await workOrderReason(workOrderId)).toBe('MATERIAL_SHORTAGE');
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect(await workOrderReason(workOrderId)).toBeNull();
    expect(await lotReason(short.lot_id)).toBe('MATERIAL_SHORTAGE');
    expect(await lotReason(long.lot_id)).toBeNull();
  });

  it('두 LOT 이 서로 다른 사유로 미달이면 각자 남고, 미달 마감의 W/O 사유가 덮지 않는다', async () => {
    const { workOrderId, slots: [first, second] } = await fx.released('x_10', 100, 2);
    await recorded(workOrderId, first.lot_id, 80);
    await recorded(workOrderId, second.lot_id, 90);

    await complete(first.lot_id, 'MATERIAL_SHORTAGE').expect(200);
    await complete(second.lot_id, 'EQUIPMENT_FAILURE').expect(200);

    expect(await workOrderReason(workOrderId)).toBe('EQUIPMENT_FAILURE');
    expect((await fx.close(workOrderId, { reasonCode: 'PLAN_CHANGE', remainderDispositionCode: 'WRITE_OFF' })).status).toBe(200);
    expect(await workOrderReason(workOrderId)).toBe('PLAN_CHANGE');
    expect([await lotReason(first.lot_id), await lotReason(second.lot_id)]).toEqual(['MATERIAL_SHORTAGE', 'EQUIPMENT_FAILURE']);
  });

  it('실적 정정 — 사유 없이 완료한 LOT 이 미달이 되면 완료가 풀리고, 미달 LOT 은 더 줄어도 완료·사유가 남다가 계획 수량을 채우면 사유가 지워진다', async () => {
    const { workOrderId, slots: [full, short] } = await fx.released('x_10', 100, 2);
    const fullResult = await recorded(workOrderId, full.lot_id, 100);
    let shortResult = await recorded(workOrderId, short.lot_id, 80);
    await complete(full.lot_id).expect(200);
    await complete(short.lot_id, 'MATERIAL_SHORTAGE').expect(200);

    await correct(fullResult, 90);
    shortResult = await correct(shortResult, 70);

    expect(await lot(full.lot_id)).toEqual({ completed_at: null, completion_variance_reason_code: null });
    expect(await lot(short.lot_id)).toEqual({ completed_at: expect.any(Date), completion_variance_reason_code: 'MATERIAL_SHORTAGE' });
    await correct(shortResult, 100);
    expect(await lot(short.lot_id)).toEqual({ completed_at: expect.any(Date), completion_variance_reason_code: null });
  });

  it('실적 취소로 미달 LOT 의 배분이 0 이 되면 완료가 풀리고 사유도 지워진다', async () => {
    const { workOrderId, slots: [slot] } = await fx.released('x_10', 100, 1);
    const resultId = await recorded(workOrderId, slot.lot_id, 50);
    await complete(slot.lot_id, 'QUALITY_DEFECT').expect(200);

    await post(`/production/production-results/${resultId}:cancel`, { reasonCode: 'DUPLICATE_ENTRY' }).expect(201);

    expect(await lot(slot.lot_id)).toEqual({ completed_at: null, completion_variance_reason_code: null });
  });
});
