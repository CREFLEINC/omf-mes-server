/**
 * 피처 017 이야기 3 — 최종 마감 뒤에는 W/O 를 고칠 수 없다(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
 *
 * ⭐ S1 에는 `:finalize` 가 없으므로 Q7·Q8 은 최종 마감 줄을 시험이 직접 넣는다(`markFinalized`) — 검증 대상은 잠금이다(tasks T026).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const LOCKED = (message: string) => [expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED', message })];

describe('피처 017 최종 마감 잠금 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCL17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 품목 X W/O(P1·P2 각 100) — A-LOT 투입 120, 실적 P1 100·P2 100, POP 마감(정상). */
  async function closedWorkOrder() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    const input = await fx.consume(workOrderId, lot, 120, AT(1)).expect(201);
    const first = await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, slots, lot, consumptionId: input.body.materialConsumptionId as number, resultId: first.body.productionResultId as number };
  }

  const correct = (resultId: number) => fx.http().post(`/api/production/production-results/${resultId}:correct`).set('Cookie', fx.cookie)
    .set('Idempotency-Key', randomUUID()).send({ reasonCode: 'MISCOUNT', note: '집계 오기' });
  const requestApproval = (resultId: number) => fx.http().post(`/api/production/production-results/${resultId}:request-approval`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({ reason: '수량 정정' });
  const defect = (lotId: bigint) => fx.http().post('/api/quality/defect-records').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
    .send({ sourceCode: 'MATERIAL', defectCodeId: Number(fx.ids.defectCode), defectQty: 1, uomId: Number(fx.uom), detectedAt: AT(6), lotId: Number(lotId) });

  it('Q7·US3-1·US3-2·FR-012·SC-004 최종 마감 W/O — 투입·투입 정정·실적·실적 정정·정정 상신·불량 모두 400 STATE_LOCKED 각 문구, 아무것도 남지 않는다', async () => {
    const wo = await closedWorkOrder();
    await fx.markFinalized(wo.workOrderId);
    const before = {
      consumptions: await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } }),
      results: await prisma.production_result.count({ where: { work_order_id: wo.workOrderId } }),
      approvals: await prisma.approval_request.count({ where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(wo.resultId) } }),
      defects: await prisma.defect_record.count({ where: { work_order_id: wo.workOrderId } }),
    };

    const input = await fx.consume(wo.workOrderId, wo.lot, 10, AT(5)).expect(400);
    expect(input.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 투입할 수 없습니다'));
    const other = await fx.materialLot('A');
    const change = await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.wip.workerNo).send({
        workOrderId: Number(wo.workOrderId), itemId: Number(other.itemId), lotId: Number(other.lotId), inputQty: 5, uomId: Number(fx.uom),
        occurredAt: AT(5, 10), replacedConsumptionId: wo.consumptionId, changeReasonCode: 'NORMAL',
      }).expect(400);
    expect(change.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 투입할 수 없습니다'));
    const result = await fx.result(wo.workOrderId, wo.slots[1].lot_id, 5, AT(5, 20)).expect(400);
    expect(result.body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 등록할 수 없습니다'));
    expect((await correct(wo.resultId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 정정할 수 없습니다'));
    expect((await requestApproval(wo.resultId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 실적을 정정할 수 없습니다'));
    expect((await defect(wo.lot.lotId).expect(400)).body.errors).toEqual(LOCKED('최종 마감된 작업지시라 불량을 등록할 수 없습니다'));

    expect({
      consumptions: await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } }),
      results: await prisma.production_result.count({ where: { work_order_id: wo.workOrderId } }),
      approvals: await prisma.approval_request.count({ where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(wo.resultId) } }),
      defects: await prisma.defect_record.count({ where: { work_order_id: wo.workOrderId } }),
    }).toEqual(before);
  });

  it('Q7·US3-1 POP 미전송 투입이 최종 마감 뒤 도착 — 그 단말 요청은 거절된다(마감된 W/O 는 POP 범위 밖 401 「마감됐습니다」)', async () => {
    const wo = await closedWorkOrder();
    await fx.markFinalized(wo.workOrderId);
    const pop = await fx.pop(`Q7-${fx.wip.next()}`, { can_input_material: true, can_input_result: true });
    const late = await fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), pop).send({
      workOrderId: Number(wo.workOrderId), itemId: Number(wo.lot.itemId), lotId: Number(wo.lot.lotId), inputQty: 3, uomId: Number(fx.uom), occurredAt: AT(1, 30),
    }).expect(401);
    expect(late.body.errors[0].message).toContain('이 W/O 는 마감됐습니다');
    expect(await prisma.material_consumption.count({ where: { work_order_id: wo.workOrderId } })).toBe(1);
  });

  it('Q8·US3-3·FR-014 POP 마감만 된 W/O — 지연 실적·실적 정정·투입·반납 모두 받는다', async () => {
    const wo = await closedWorkOrder();
    await fx.issue(wo.lot.lotId, 150, wo.workOrderId, AT(0, 30));
    await fx.consume(wo.workOrderId, wo.lot, 10, AT(4)).expect(201);
    await fx.result(wo.workOrderId, wo.slots[1].lot_id, 5, AT(4, 10)).expect(201);
    await correct(wo.resultId).expect(201);
    const returned = await fx.returnLot(wo.lot.lotId, 20).expect(201);
    expect(returned.body.lines[0]).toMatchObject({ workOrderId: Number(wo.workOrderId), attributionCode: 'AUTO_LATEST_ISSUE' });
    await defect(wo.lot.lotId).expect(201);
  });

  it('US3-1 W/O 상세 — 최종 마감 전에는 최종 마감 칸이 없고, 최종 마감 줄이 서면 시각·방식이 보인다', async () => {
    const wo = await closedWorkOrder();
    const before = await fx.http().get(`/api/production/work-orders/${wo.workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(before.body).toMatchObject({ statusCode: 'CLOSED', materialInputManaged: true });
    expect(before.body).not.toHaveProperty('finalizedAt');
    await fx.markFinalized(wo.workOrderId, 'AUTO');
    const after = await fx.http().get(`/api/production/work-orders/${wo.workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(after.body).toMatchObject({ statusCode: 'CLOSED', finalizeMethodCode: 'AUTO', finalizedAt: expect.any(String) });
    expect(after.body).not.toHaveProperty('finalizedByName');
  });
});
