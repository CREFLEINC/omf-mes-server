/**
 * 실적 수량의 소수 자리(결함 13 · 사용자 결정 2026-12-21) — 전에는 EA W/O 에 3.7 개를 받아 진척·마감·ERP 생산입고가 3.7개가 됐다.
 * 등록·정정 모두 단위 마스터의 소수 자리까지만 받는다. BOM 소요량·자재 소모는 이 검사를 타지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = '2026-12-21T02:00:00.000Z';

describe('실적 수량 소수 자리 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let eaCode: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RESQTY');
    await fx.setup();
    const ea = await prisma.uom.findUniqueOrThrow({ where: { uom_id: fx.uom } });
    expect(ea.decimal_scale).toBe(0);
    eaCode = ea.uom_code;
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: object) => fx.http().post(`/api/production/${path}`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send(body);
  const record = (workOrderId: bigint, uomId: bigint, body: object) => post('production-results', {
    workOrderId: Number(workOrderId), uomId: Number(uomId), resultSourceCode: 'MANUAL', occurredAt: AT, ...body,
  });
  const allocate = (lotId: bigint, qty: number) => ({ lotId: Number(lotId), allocatedQty: qty });
  const results = (workOrderId: bigint) => prisma.production_result.count({ where: { work_order_id: workOrderId } });
  const rangeError = (field: string, message: string) => [expect.objectContaining({ field, code: 'RANGE', message })];

  it('정수 단위(EA) W/O 에 소수 수량을 보내면 그 칸이 400 이고 실적이 남지 않는다 — LOT 배분 3.5 + 0.5 도 막힌다', async () => {
    const { workOrderId, slots: [a, b] } = await fx.released('x_10', 10, 2);
    const integerOnly = `${eaCode} 단위는 정수로만 적을 수 있습니다.`;

    const good = await record(workOrderId, fx.uom, { goodQty: 3.7, lotAllocations: [allocate(a.lot_id, 3.7)] }).expect(400);
    const defect = await record(workOrderId, fx.uom, { goodQty: 2, defectQty: 1.5, lotAllocations: [allocate(a.lot_id, 2)] }).expect(400);
    const split = await record(workOrderId, fx.uom, { goodQty: 4, lotAllocations: [allocate(a.lot_id, 3.5), allocate(b.lot_id, 0.5)] }).expect(400);

    expect(good.body.errors).toEqual(rangeError('goodQty', integerOnly));
    expect(defect.body.errors).toEqual(rangeError('defectQty', integerOnly));
    expect(split.body.errors).toEqual(rangeError('lotAllocations', integerOnly));
    expect(await results(workOrderId)).toBe(0);
    await record(workOrderId, fx.uom, { goodQty: 4, lotAllocations: [allocate(a.lot_id, 3), allocate(b.lot_id, 1)] }).expect(201);
  });

  it('소수 단위(KG) W/O 는 단위의 소수 자리(3)까지 받는다', async () => {
    const kg = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'KG' } });
    expect(kg.decimal_scale).toBe(3);
    const { workOrderId, slots: [slot] } = await fx.released('x_10', 10, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { uom_id: kg.uom_id } });
    await prisma.lot.update({ where: { lot_id: slot.lot_id }, data: { uom_id: kg.uom_id } });

    const rejected = await record(workOrderId, kg.uom_id, { goodQty: 1.2345, lotAllocations: [allocate(slot.lot_id, 1.2345)] }).expect(400);

    expect(rejected.body.errors).toEqual(rangeError('goodQty', '소수 3자리까지 적을 수 있습니다.'));
    expect(await results(workOrderId)).toBe(0);
    await record(workOrderId, kg.uom_id, { goodQty: 1.234, lotAllocations: [allocate(slot.lot_id, 1.234)] }).expect(201);
  });

  it('정정도 원래 실적 단위의 소수 자리까지다 — EA 실적을 3.7 로 고치면 400 이고 정정본이 남지 않는다', async () => {
    const { workOrderId, slots: [slot] } = await fx.released('x_10', 10, 1);
    const created = await record(workOrderId, fx.uom, { goodQty: 4, lotAllocations: [allocate(slot.lot_id, 4)] }).expect(201);
    const correct = (goodQty: number) => post(`production-results/${String(created.body.productionResultId)}:correct`, { reasonCode: 'ACTUAL_QTY_DIFF', goodQty });

    const rejected = await correct(3.7).expect(400);

    expect(rejected.body.errors).toEqual(rangeError('goodQty', `${eaCode} 단위는 정수로만 적을 수 있습니다.`));
    expect(await results(workOrderId)).toBe(1);
    await correct(3).expect(201);
    expect(await results(workOrderId)).toBe(2);
  });
});
