/**
 * W/O 취소가 그 W/O 의 공정 검사(PQC) 의뢰를 취소한다(결함 15 · 사용자 결정 2026-12-22) — 전에는 대기·생략으로 남아
 * 검사 대기 목록·대시보드에 보였고 결과도 저장·확정할 수 있었다. 확정까지 끝난 의뢰는 검사 기록이라 남긴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { createItemInspectionPlan } from './support/item-inspection-plan-fixture';
import { WipLotFixture } from './support/wip-lot-fixture';

const PREFIX = 'WCPQC';
const CANCELLED_MESSAGE = '취소된 의뢰입니다. 결과를 저장할 수 없습니다.';

describe('W/O 취소와 공정 검사 의뢰 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, PREFIX, ['W-02-06', 'W-01-01']);
    await fx.setup();
    // 판정 확정은 작업자가 연결된 계정만 한다.
    await prisma.worker.update({ where: { worker_id: fx.ids.workerId }, data: { app_user_id: fx.ids.userId } });
    // X 제품에만 PQC 기준을 둔다 — 배포하면 의뢰가 대기로 서고, 기준이 없는 OTH 제품은 생략으로 선다.
    await createItemInspectionPlan(prisma, fx.ids.itemX, `${PREFIX}-PQC-${fx.run}`, 'PQC');
  });

  afterAll(async () => {
    await app.close();
  });

  const pqc = (workOrderId: bigint) =>
    prisma.inspection_request.findFirstOrThrow({ where: { work_order_id: workOrderId, inspection_type_code: 'PQC' } });
  const cancel = async (workOrderId: bigint) => {
    const { version_no } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(version_no)).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);
  };
  const saveResult = (inspectionRequestId: bigint, statusCode: 'DRAFT' | 'CONFIRMED') =>
    fx.http().post('/api/quality/inspection-results').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      inspectionRequestId: Number(inspectionRequestId), inspectedQty: 1, acceptedQty: 1, rejectedQty: 0, heldQty: 0,
      uomId: Number(fx.ids.uom), inspectedAt: '2026-12-22T03:00:00.000Z', statusCode,
      ...(statusCode === 'CONFIRMED' ? { overallJudgmentCode: 'ACCEPTED' } : {}),
    });

  it('배포한 W/O 를 취소하면 대기 중인 공정 검사 의뢰가 취소되고 검사 대기 목록에서 빠진다', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('x_10');
    const before = await pqc(workOrderId);
    expect(before.status_code).toBe('REQUESTED');

    await cancel(workOrderId);

    expect(await pqc(workOrderId)).toMatchObject({ status_code: 'CANCELLED', version_no: before.version_no + 1, updated_by: fx.ids.userId });
    const pending = await fx.http().get(`/api/quality/inspection-requests?inspectionTypeCode=PQC&workOrderId=${workOrderId}&pendingOnly=true`)
      .set('Cookie', fx.cookie).expect(200);
    expect(pending.body.items).toEqual([]);
  });

  it('기준이 없어 생략으로 선 공정 검사 의뢰도 W/O 취소 때 취소된다', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('oth_10');
    expect((await pqc(workOrderId)).status_code).toBe('SKIPPED');

    await cancel(workOrderId);

    expect((await pqc(workOrderId)).status_code).toBe('CANCELLED');
  });

  it('확정까지 끝난 공정 검사 의뢰는 W/O 를 취소해도 완료로 남는다', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('x_10');
    const before = await prisma.inspection_request.update({
      where: { inspection_request_id: (await pqc(workOrderId)).inspection_request_id }, data: { status_code: 'COMPLETED' },
    });

    await cancel(workOrderId);

    expect(await pqc(workOrderId)).toMatchObject({ status_code: 'COMPLETED', version_no: before.version_no });
  });

  it('취소된 의뢰에는 결과를 저장할 수 없다 — 400 STATE_LOCKED', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('x_10');
    await cancel(workOrderId);

    const { body } = await saveResult((await pqc(workOrderId)).inspection_request_id, 'CONFIRMED').expect(400);

    expect(body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED', message: CANCELLED_MESSAGE });
    expect(await pqc(workOrderId)).toMatchObject({ status_code: 'CANCELLED' });
  });

  it('작성 중이던 결과도 의뢰가 취소되면 확정할 수 없다 — 의뢰가 완료로 되살아나지 않는다', async () => {
    const { workOrderId, lots: [slot] } = await fx.releasedWorkOrder('x_10');
    await fx.result(workOrderId, slot.lot_id, 10, '2026-12-21T02:00:00.000Z').expect(201);
    const request = await pqc(workOrderId);
    await saveResult(request.inspection_request_id, 'DRAFT').expect(201);
    const draft = await prisma.inspection_result.findFirstOrThrow({ where: { inspection_request_id: request.inspection_request_id } });
    // 실적이 붙은 W/O 는 관리웹에서 취소할 수 없다 — 추적 시스템 연동 취소가 남긴 모양을 그대로 만든다.
    await prisma.inspection_request.update({ where: { inspection_request_id: request.inspection_request_id }, data: { status_code: 'CANCELLED' } });

    const { body } = await fx.http().post(`/api/quality/inspection-results/${draft.inspection_result_id}:confirm`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(draft.version_no)).send({ overallJudgmentCode: 'ACCEPTED' }).expect(400);

    expect(body.errors[0]).toMatchObject({ scope: 'screen', code: 'STATE_LOCKED', message: CANCELLED_MESSAGE });
    expect((await pqc(workOrderId)).status_code).toBe('CANCELLED');
    expect((await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: draft.inspection_result_id } })).status_code).toBe('DRAFT');
  });
});
