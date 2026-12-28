/**
 * 생산 계획 조회 2 + CRUD 3(I-24 PR ①a·②) + `:confirm` 전개(PR ③).
 *
 * ⚠ 계획 행은 **실제 오퍼레이션 호출**로 만든다(§8-1 관행) — 확정도 PR ③ 부터는
 * `:confirm` 이 한다(PR ② 가 `prisma.production_plan.update` 로 심어 둔 세 자리를 바꿨다).
 * 공정 0건 Routing 에 매달린 계획만 확정 상태를 prisma 로 심는다 — 그 조합(확정 + 공정
 * 0건)을 만들 오퍼레이션이 없고, 그 조합이 갈래 순서(§3-7)의 증거다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { ShiftService } from '../src/mdm/shift/shift.service';
import { lockSlot } from '../src/planning/production-plan/plan-slot';
import { lockPlan } from '../src/planning/production-plan/production-plan.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';

const LOGIN_ID = 'e2e-pp24-probe';
const PASSWORD = 'PP24-검사-비밀번호';
const PREFIX = 'PP24';
const ROLE = 'E2E_PP24';

function validator(operation: string, status = '200'): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('생산 계획 조회 · CRUD (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];

  let orderAId = 0;
  let orderBId = 0;
  let orderWId = 0; // POST·PUT·DELETE 전용 ERP W/O — 목록 테스트와 겹치지 않는다.
  let uomId = 0;
  let bomId = 0;
  let routingId = 0;
  let emptyRoutingId = 0; // 공정 0건 — 400 LINE_REQUIRED 용
  const unusableRoutingIds = { draft: 0, expired: 0, otherItem: 0, laterObsolete: 0 };
  let plantId = BigInt(0);
  let locationId = 0;
  let operationIds: number[] = []; // seq 10·20·30 순
  let lineId = 0;
  let shiftId = 0; // 공장의 사용 중 교대 — 라인을 정한 계획이 쓴다(사용자 2026-12-02)
  let foreignShiftId = 0; // 다른 공장의 교대

  let planAId = 0; // productionOrderA · DRAFT · plan_date 2026-09-01
  let planBId = 0; // productionOrderA · CONFIRMED · plan_date 2026-09-10
  let planCId = 0; // productionOrderB · DRAFT · plan_date 2026-09-05
  let planDId = 0; // productionOrderA · DRAFT · plan_date 2026-08-20 — 가장 늦게 만들지만 가장 이른 날짜(정렬이 id 순이 아니라 plan_date 순임을 못 박는다)

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    // 열어 두지 않으면 supertest 가 첫 요청이 끝날 때 서버를 닫아 동시에 보낸 나머지가 끊긴다.
    await app.listen(0);
    prisma = app.get(PrismaService);

    await cleanup();
    await makeCatalog();
    await makeUser();
    cookie = await login();
    await makePlanFixtures();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('목록', () => {
    it('1. productionOrderId 로 걸러진다', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/planning/production-plans')
        .query({ productionOrderId: orderAId })
        .set('Cookie', cookie)
        .expect(200);

      // plan_date asc 다 — id 순(A→B→D)이 아니라 날짜 순(D:08-20→A:09-01→B:09-10)이어야 한다.
      expect(response.body.items.map((item: { productionPlanId: number }) => item.productionPlanId)).toEqual([
        planDId,
        planAId,
        planBId,
      ]);
      expect(validator('GET /planning/production-plans')(response.body)).toBe(true);
    });

    it('2. statusCode 로 걸러진다', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/planning/production-plans')
        .query({ productionOrderId: orderAId, statusCode: 'CONFIRMED' })
        .set('Cookie', cookie)
        .expect(200);

      expect(response.body.items.map((item: { productionPlanId: number }) => item.productionPlanId)).toEqual([planBId]);
    });

    it('3. planDateFrom·planDateTo 구간으로 걸러진다', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/planning/production-plans')
        .query({ productionOrderId: orderBId, planDateFrom: '2026-09-03', planDateTo: '2026-09-08' })
        .set('Cookie', cookie)
        .expect(200);

      expect(response.body.items.map((item: { productionPlanId: number }) => item.productionPlanId)).toEqual([planCId]);
    });

    it('4. statusCode × planDate 모순은 빈 목록이고 400 이 아니다', async () => {
      const response = await request(app.getHttpServer())
        .get('/api/planning/production-plans')
        .query({ productionOrderId: orderAId, statusCode: 'CONFIRMED', planDateFrom: '2026-09-01', planDateTo: '2026-09-02' })
        .set('Cookie', cookie)
        .expect(200);

      expect(response.body.items).toEqual([]);
    });
  });

  describe('상세', () => {
    it('5. ETag 로 version_no 를 내린다', async () => {
      const response = await request(app.getHttpServer())
        .get(`/api/planning/production-plans/${planAId}`)
        .set('Cookie', cookie)
        .expect(200);

      expect(response.headers.etag).toBe('1');
      expect(response.body.splitOfPlanId).toBeUndefined();
      expect(validator('GET /planning/production-plans/{productionPlanId}')(response.body)).toBe(true);
    });

    it('6. 없는 계획은 404', async () => {
      await request(app.getHttpServer())
        .get('/api/planning/production-plans/999999999')
        .set('Cookie', cookie)
        .expect(404);
    });
  });

  describe('POST', () => {
    it('7. required 6 으로 만들면 201 이고 statusCode 가 DRAFT 다', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: '2026-09-21', plannedQty: 40, uomId, bomId, routingId })
        .expect(201);

      expect(response.body.statusCode).toBe('DRAFT');
      expect(validator('POST /planning/production-plans', '201')(response.body)).toBe(true);
    });

    it('8. planNo 가 PP-{YYYYMMDD}-{SEQ4} 형식이고 planDate 를 기간 키로 쓴다', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: '2026-09-22', plannedQty: 40, uomId, bomId, routingId })
        .expect(201);

      expect(response.body.planNo).toMatch(/^PP-\d{8}-\d{4}$/);
      expect(response.body.planNo.startsWith('PP-20260922-')).toBe(true);
    });

    it('저장이 실패하면 계획이 남지 않고, 같은 키로 다시 보내면 한 건만 선다', async () => {
      const key = randomUUID();
      const send = () => request(app.getHttpServer()).post('/api/planning/production-plans').set('Cookie', cookie).set('Idempotency-Key', key)
        .send({ productionOrderId: orderWId, planDate: '2026-09-23', plannedQty: 1, uomId, bomId, routingId });

      const done = await expectOnceAfterFailure(prisma, send, 201);

      expect(validator('POST /planning/production-plans', '201')(done.body)).toBe(true);
    });

    it('9. 없는 productionOrderId 는 400 INVALID(404 가 아니다)', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: 999999999, planDate: '2026-09-23', plannedQty: 40, uomId, bomId, routingId })
        .expect(400);

      expect(response.body.errors[0]).toMatchObject({ field: 'productionOrderId', code: 'INVALID' });
    });

    it('10. plannedQty <= 0 은 400', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: '2026-09-23', plannedQty: 0, uomId, bomId, routingId })
        .expect(400);

      expect(response.body.errors[0]).toMatchObject({ field: 'plannedQty', code: 'INVALID' });
    });

    it('11. splitOfPlanId 가 저장되고 응답엔 없다', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          productionOrderId: orderWId,
          planDate: '2026-09-24',
          plannedQty: 10,
          uomId,
          bomId,
          routingId,
          splitOfPlanId: { sourcePlanId: planAId, reasonCode: 'ENGINEERING_CHANGE' },
        })
        .expect(201);

      expect(response.body.splitOfPlanId).toBeUndefined();
      const saved = await prisma.production_plan.findUniqueOrThrow({
        where: { production_plan_id: BigInt(response.body.productionPlanId) },
      });
      expect(saved.split_of_plan_id).toBe(BigInt(planAId));
      expect(saved.split_reason_code).toBe('ENGINEERING_CHANGE');
    });

    it('12. splitOfPlanId.reasonCode 가 그룹 밖이면 400 INVALID', async () => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          productionOrderId: orderWId,
          planDate: '2026-09-25',
          plannedQty: 10,
          uomId,
          bomId,
          routingId,
          splitOfPlanId: { sourcePlanId: planAId, reasonCode: 'NOT_A_REAL_CODE' },
        })
        .expect(400);

      expect(response.body.errors[0]).toMatchObject({ field: 'splitOfPlanId.reasonCode', code: 'INVALID' });
    });
  });

  describe('PUT', () => {
    let planPutId = 0;

    it('13. DRAFT 계획의 여섯 칸이 고쳐지고 version_no 가 오른다', async () => {
      planPutId = await createPlan('2026-09-26', 15);
      const version = await etagOf(planPutId);

      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planPutId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .send({
          planDate: '2026-09-27',
          plannedQty: 22,
          bomId,
          routingId,
          plannedLineId: lineId,
          plannedShiftId: shiftId,
          remarks: '수정 메모',
        })
        .expect(200);

      expect(response.body).toMatchObject({
        planDate: '2026-09-27', plannedQty: 22, plannedLineId: lineId, plannedShiftId: shiftId, remarks: '수정 메모', versionNo: 2,
      });
    });

    it('14. plannedLineId:null·remarks:null 은 해제(라인을 비우면 교대도 비운다), 생략은 유지다', async () => {
      const version = await etagOf(planPutId);

      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planPutId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .send({ plannedLineId: null, remarks: null })
        .expect(200);

      expect(response.body.plannedLineId).toBeUndefined();
      expect(response.body.plannedShiftId).toBeUndefined();
      expect(response.body.remarks).toBeUndefined();
      // planDate·plannedQty 는 생략했으니 test13 값을 유지한다.
      expect(response.body).toMatchObject({ planDate: '2026-09-27', plannedQty: 22, versionNo: 3 });
    });

    it('14-1. plannedQty 가 0 이면 400 INVALID — DB CHECK 를 앞지른다', async () => {
      const version = await etagOf(planPutId);

      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planPutId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .send({ plannedQty: 0 })
        .expect(400);

      expect(response.body.errors[0]).toMatchObject({ field: 'plannedQty', code: 'INVALID' });
    });

    it('15. If-Match 어긋남은 409 VERSION_CONFLICT', async () => {
      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planPutId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', '1')
        .send({ remarks: '충돌' })
        .expect(409);

      expect(response.body).toMatchObject({ conflictCause: 'user', code: 'VERSION_CONFLICT' });
    });

    it('16. 확정된 계획은 400 STATE_LOCKED — If-Match 를 맞게 보내도 그렇다', async () => {
      const confirmedId = await createPlan('2026-09-28', 5);
      await confirmPlan(confirmedId);
      const version = await etagOf(confirmedId);

      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${confirmedId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .send({ remarks: '확정 뒤 수정 시도' })
        .expect(400);

      expect(response.body.errors[0]).toMatchObject({ field: 'statusCode', code: 'STATE_LOCKED' });

      // ⭐ 순서(잠금 → If-Match → 상태)를 가르는 유일한 조합 — 확정된 계획에 «어긋난» 토큰을
      // 주면 상태 검사(400)가 아니라 토큰 검사(409)가 먼저 걸린다(§4-2 · 리뷰 #276 Minor).
      const conflict = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${confirmedId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', '99')
        .send({ remarks: '토큰이 먼저다' })
        .expect(409);

      expect(conflict.body).toMatchObject({ code: 'VERSION_CONFLICT' });
    });
  });

  describe('DELETE', () => {
    it('17. DRAFT 계획을 지우면 204 이고 행이 사라진다', async () => {
      const deletableId = await createPlan('2026-09-29', 8);
      const version = await etagOf(deletableId);

      await request(app.getHttpServer())
        .delete(`/api/planning/production-plans/${deletableId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .expect(204);

      await request(app.getHttpServer())
        .get(`/api/planning/production-plans/${deletableId}`)
        .set('Cookie', cookie)
        .expect(404);
    });

    it('18. 확정된 계획은 409 INVALID_STATE(400 도 404 도 아니다)', async () => {
      const confirmedId = await createPlan('2026-09-30', 8);
      await confirmPlan(confirmedId);
      const version = await etagOf(confirmedId);

      const response = await request(app.getHttpServer())
        .delete(`/api/planning/production-plans/${confirmedId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .expect(409);

      expect(response.body).toMatchObject({ conflictCause: 'user', code: 'INVALID_STATE' });

      // ⭐ 같은 순서 그물 — 확정된 계획 + 어긋난 토큰이면 409 VERSION_CONFLICT 가 먼저다.
      const conflict = await request(app.getHttpServer())
        .delete(`/api/planning/production-plans/${confirmedId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', '99')
        .expect(409);

      expect(conflict.body).toMatchObject({ code: 'VERSION_CONFLICT' });
    });

    it('19. If-Match 어긋남은 409 VERSION_CONFLICT', async () => {
      const targetId = await createPlan('2026-10-01', 8);

      const response = await request(app.getHttpServer())
        .delete(`/api/planning/production-plans/${targetId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', '99')
        .expect(409);

      expect(response.body).toMatchObject({ conflictCause: 'user', code: 'VERSION_CONFLICT' });
    });

    it('20. 분할 자식이 있는 원본 계획은 409 INVALID_STATE(§0 R-8 — SUCCESSOR_EXISTS 가 아니다)', async () => {
      const originId = await createPlan('2026-10-02', 30);
      await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          productionOrderId: orderWId,
          planDate: '2026-10-03',
          plannedQty: 10,
          uomId,
          bomId,
          routingId,
          splitOfPlanId: { sourcePlanId: originId, reasonCode: 'PART_SHORTAGE' },
        })
        .expect(201);
      const version = await etagOf(originId);

      const response = await request(app.getHttpServer())
        .delete(`/api/planning/production-plans/${originId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .expect(409);

      expect(response.body).toMatchObject({ conflictCause: 'user', code: 'INVALID_STATE' });
      expect(response.body.message).toContain('분할');
    });

    /** 확정 취소(`:unconfirm-plans`)가 남기는 모양 — 계획은 작성중, 전개한 W/O 는 CANCELLED 로 계획을 가리킨 채 남는다. */
    const unconfirmed = async (planDate: string): Promise<{ planId: number; workOrderIds: bigint[] }> => {
      const planId = await createPlan(planDate, 8);
      await confirmPlan(planId);
      await prisma.work_order.updateMany({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'CANCELLED' } });
      await prisma.production_plan.update({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'DRAFT', confirmed_at: null, confirmed_by: null } });
      return { planId, workOrderIds: (await workOrdersOf(planId)).map((row) => row.work_order_id) };
    };
    const remove = async (planId: number) => request(app.getHttpServer()).delete(`/api/planning/production-plans/${planId}`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', await etagOf(planId));

    it('20-1. 확정을 취소한 계획을 지우면 204 · 취소 W/O 는 남고 계획 연결이 빈다(사용자 2026-12-02)', async () => {
      const { planId, workOrderIds } = await unconfirmed('2026-10-04');
      expect(workOrderIds).toHaveLength(3);

      await remove(planId).then((response) => expect(response.status).toBe(204));

      expect(await prisma.production_plan.count({ where: { production_plan_id: BigInt(planId) } })).toBe(0);
      const left = await prisma.work_order.findMany({ where: { work_order_id: { in: workOrderIds } } });
      expect(left.map((row) => [row.status_code, row.production_plan_id, row.version_no])).toEqual(workOrderIds.map(() => ['CANCELLED', null, 2]));
    });

    it('20-2. 작성중 계획에 취소되지 않은 W/O 가 있으면 409 INVALID_STATE 이고 아무것도 바꾸지 않는다', async () => {
      const { planId, workOrderIds } = await unconfirmed('2026-10-05');
      await prisma.work_order.update({ where: { work_order_id: workOrderIds[0] }, data: { status_code: 'PLANNED' } });

      const response = await remove(planId);

      expect([response.status, response.body.code, response.body.message]).toEqual([409, 'INVALID_STATE', '작업지시가 남아 있어 지울 수 없습니다.']);
      expect(await prisma.work_order.count({ where: { production_plan_id: BigInt(planId) } })).toBe(3);
    });
  });


  describe(':confirm — §3-1 · 갈래 순서 §3-7', () => {
    it('21. 확정하면 200 이고 work_order 3행·work_order_dependency 2행이 선다', async () => {
      const planId = await createPlan('2026-11-01', 40);
      const response = await confirmPlan(planId);

      expect(response.body).toMatchObject({ productionPlanId: planId, statusCode: 'CONFIRMED', versionNo: 2 });
      expect(response.body.confirmedAt).toEqual(expect.any(String));
      expect(validator('POST /planning/production-plans/{productionPlanId}:confirm')(response.body)).toBe(true);

      const workOrders = await workOrdersOf(planId);
      expect(workOrders).toHaveLength(3);
      expect(await dependencyRowsOf(workOrders)).toHaveLength(2);
    });

    it('22. 전개분의 order_qty 는 planned_qty 이고 status_code=PLANNED·work_order_type_code=NORMAL 이다', async () => {
      const planId = await createPlan('2026-11-02', 40);
      await confirmPlan(planId);

      const workOrders = await workOrdersOf(planId);
      expect(workOrders.map((row) => Number(row.order_qty))).toEqual([40, 40, 40]);
      expect(workOrders.map((row) => row.status_code)).toEqual(['PLANNED', 'PLANNED', 'PLANNED']);
      expect(workOrders.map((row) => row.work_order_type_code)).toEqual(['NORMAL', 'NORMAL', 'NORMAL']);
      expect(workOrders.map((row) => Number(row.routing_operation_id))).toEqual(operationIds);
      expect(workOrders.every((row) => row.work_order_no.startsWith('WO-'))).toBe(true);
    });

    it('⭐ 계획에 라인이 없으면 전개된 W/O 의 라인·기본 위치 셋은 비어 있다', async () => {
      const planId = await createPlan('2026-11-03', 40);
      await confirmPlan(planId);

      for (const workOrder of await workOrdersOf(planId)) {
        expect(workOrder.production_line_id).toBeNull();
        expect(workOrder.default_wip_location_id).toBeNull();
        expect(workOrder.default_fg_location_id).toBeNull();
        expect(workOrder.default_scrap_location_id).toBeNull();
      }
    });

    it('⭐ 계획에 라인이 있으면 전개된 W/O 에 그 라인과 라인의 기본 위치 셋을 넣는다', async () => {
      await prisma.production_line.update({
        where: { production_line_id: BigInt(lineId) },
        data: { default_wip_location_id: BigInt(locationId), default_fg_location_id: BigInt(locationId) },
      });
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: '2026-11-04', plannedQty: 40, uomId, bomId, routingId, plannedLineId: lineId, plannedShiftId: shiftId })
        .expect(201);
      const planId = response.body.productionPlanId as number;
      await confirmPlan(planId);

      for (const workOrder of await workOrdersOf(planId)) {
        expect(workOrder.production_line_id).toBe(BigInt(lineId));
        // 기본 WIP 위치는 W/O 에 싣지 않는다(d884945b, #1168).
        expect(workOrder.default_wip_location_id).toBeNull();
        expect(workOrder.default_fg_location_id).toBe(BigInt(locationId));
        // 라인에 비어 있는 칸은 W/O 에도 비운다 — 4M 에서 고른다.
        expect(workOrder.default_scrap_location_id).toBeNull();
      }
    });

    it('⭐ 계획에 라인이 없으면 품목 기본 라인을 전개분 전부에 넣고, 계획 라인이 이기며, 사용 중지한 연결은 안 쓴다 (사용자 결정 2026-12-21)', async () => {
      const order = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      const itemLine = await prisma.production_line.create({
        data: { plant_id: plantId, line_code: `${PREFIX}-OP1`, line_name: '계획검사조립라인', default_fg_location_id: BigInt(locationId) },
      });
      const link = await prisma.item_production_line.create({
        data: { plant_id: plantId, item_id: order.item_id, production_line_id: itemLine.production_line_id, is_default: true },
      });
      try {
        const planId = await createPlan('2026-11-21', 10);
        await confirmPlan(planId);
        // 숫자로 비교한다 — BigInt 는 jest 일꾼이 실패 내용을 넘기지 못한다.
        expect((await workOrdersOf(planId)).map((row) => [Number(row.production_line_id), Number(row.default_fg_location_id)]))
          .toEqual(operationIds.map(() => [Number(itemLine.production_line_id), locationId]));

        const lined = await request(app.getHttpServer())
          .post('/api/planning/production-plans')
          .set('Cookie', cookie)
          .set('Idempotency-Key', randomUUID())
          .send({ productionOrderId: orderWId, planDate: '2026-11-22', plannedQty: 10, uomId, bomId, routingId, plannedLineId: lineId, plannedShiftId: shiftId })
          .expect(201);
        await confirmPlan(lined.body.productionPlanId as number);
        expect((await workOrdersOf(lined.body.productionPlanId as number)).map((row) => Number(row.production_line_id))).toEqual(operationIds.map(() => lineId));

        await prisma.item_production_line.update({ where: { item_production_line_id: link.item_production_line_id }, data: { is_active: false } });
        const stopped = await createPlan('2026-11-23', 10);
        await confirmPlan(stopped);
        expect((await workOrdersOf(stopped)).map((row) => row.production_line_id)).toEqual(operationIds.map(() => null));
      } finally {
        await prisma.item_production_line.delete({ where: { item_production_line_id: link.item_production_line_id } });
      }
    });

    it('⭐ 품목 기본 매핑의 설비·금형을 필요한 공정에만 배정하고, 계획에 라인이 없으면 설비의 라인을 쓴다', async () => {
      await prisma.production_line.update({
        where: { production_line_id: BigInt(lineId) },
        data: { default_wip_location_id: BigInt(locationId), default_fg_location_id: BigInt(locationId) },
      });
      const equipment = await prisma.equipment.create({
        data: { plant_id: plantId, equipment_code: `${PREFIX}-EQ`, equipment_name: '계획검사사출기', equipment_type_code: 'PRESS', status_code: 'IN_SERVICE', production_line_id: BigInt(lineId) },
      });
      // 캐비티 4개 중 2개만 쓴다 — W/O 계획 시각의 기준 수량은 2(사용자 2026-12-02).
      const mold = await prisma.mold.create({
        data: { plant_id: plantId, mold_code: `${PREFIX}-MOLD`, mold_name: '계획검사금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD', cavity_count: 4, active_cavity_count: 2 },
      });
      const other = await prisma.mold.create({
        data: { plant_id: plantId, mold_code: `${PREFIX}-MOLD-2`, mold_name: '계획검사예비금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD' },
      });
      const order = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      await prisma.item_resource_map.createMany({
        data: [
          { plant_id: plantId, item_id: order.item_id, equipment_id: equipment.equipment_id, mold_id: mold.mold_id, is_default: true },
          { plant_id: plantId, item_id: order.item_id, mold_id: other.mold_id, priority_no: 10 },
        ],
      });
      await prisma.routing_operation.update({
        where: { routing_operation_id: BigInt(operationIds[0]) },
        data: { equipment_required: true, mold_required: true, standard_cycle_time_sec: 30 },
      });
      try {
        const planId = await createPlan('2026-11-05', 40);
        await confirmPlan(planId);

        const [injection, ...rest] = await workOrdersOf(planId);
        expect(injection).toMatchObject({
          planned_equipment_id: equipment.equipment_id,
          planned_mold_id: mold.mold_id,
          production_line_id: BigInt(lineId),
          default_wip_location_id: null, // 기본 WIP 위치는 W/O 에 싣지 않는다(d884945b, #1168).
        });
        for (const workOrder of rest) {
          expect(workOrder).toMatchObject({ planned_equipment_id: null, planned_mold_id: null, production_line_id: null });
        }
        // 표준 C/T 가 있어도 계획 시각은 늘이지 않는다 — 교대 없는 계획은 근무일 하루다(사용자 2026-12-02).
        expect((injection.planned_end_at?.getTime() ?? 0) - (injection.planned_start_at?.getTime() ?? 0)).toBe(24 * 3600_000);

        const recommended = await request(app.getHttpServer())
          .get(`/api/production/work-orders/${injection.work_order_id}/resource-recommendations`)
          .set('Cookie', cookie)
          .expect(200);
        expect(validator('GET /production/work-orders/{workOrderId}/resource-recommendations')(recommended.body)).toBe(true);
        expect(recommended.body.equipments).toEqual([
          expect.objectContaining({ equipmentId: Number(equipment.equipment_id), source: 'DEFAULT', inService: true, busy: false }),
        ]);
        expect(recommended.body.molds.map((row: { moldId: number; source: string }) => [row.moldId, row.source])).toEqual([
          [Number(mold.mold_id), 'DEFAULT'],
          [Number(other.mold_id), 'MAPPED'],
        ]);

        // 같은 계획일로 한 번 더 확정하면 같은 설비가 같은 시간대에 붙는다 — 추천이 「사용 중」을 알린다.
        // 매핑에 없는 금형을 쓴 같은 품목·공정의 W/O 는 「최근」으로 뒤에 붙고, 다른 공장의 매핑은 나오지 않는다.
        const recentMold = await prisma.mold.create({
          data: { plant_id: plantId, mold_code: `${PREFIX}-MOLD-3`, mold_name: '계획검사최근금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD' },
        });
        await prisma.work_order.update({ where: { work_order_id: rest[0].work_order_id }, data: { planned_mold_id: recentMold.mold_id } });
        const entity = await prisma.legal_entity.findFirstOrThrow({ where: { legal_entity_code: `${PREFIX}-LE` } });
        const farPlant = await prisma.plant.create({
          data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P2`, plant_name: '계획검사다른공장', timezone_code: 'Asia/Ho_Chi_Minh' },
        });
        const farMold = await prisma.mold.create({
          data: { plant_id: farPlant.plant_id, mold_code: `${PREFIX}-MOLD-FAR`, mold_name: '다른공장금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD' },
        });
        await prisma.item_resource_map.create({ data: { plant_id: farPlant.plant_id, item_id: order.item_id, mold_id: farMold.mold_id, is_default: true } });

        // 같은 라인·같은 날에 같은 설비를 쓰는 둘째 계획도 확정된다 — 이어서 만든다(사용자 2026-12-29).
        const secondPlanId = await createPlan('2026-11-05', 10);
        await confirmPlan(secondPlanId);
        const [secondInjection] = await workOrdersOf(secondPlanId);
        expect(secondInjection).toMatchObject({ planned_equipment_id: equipment.equipment_id, planned_start_at: injection.planned_start_at });
        // 다른 라인의 W/O 가 그 시간에 그 설비를 쓰면 확정이 막힌다 — 라인이 빈 W/O 도 다른 라인으로 본다.
        const rivals = { work_order_id: { in: [injection.work_order_id, secondInjection.work_order_id] } };
        const elsewhere = await prisma.production_line.create({ data: { plant_id: plantId, line_code: `${PREFIX}-LN-EQ`, line_name: '계획검사설비겹침라인' } });
        const thirdPlanId = await createPlan('2026-11-05', 10);
        for (const rivalLine of [elsewhere.production_line_id, null]) {
          await prisma.work_order.updateMany({ where: rivals, data: { production_line_id: rivalLine } });
          const blocked = await request(app.getHttpServer()).post(`/api/planning/production-plans/${thirdPlanId}:confirm`).set('Cookie', cookie)
            .set('Idempotency-Key', randomUUID()).set('If-Match', await etagOf(thirdPlanId)).expect(400);
          expect(blocked.body.errors).toEqual([expect.objectContaining({ field: 'plannedEquipmentId', code: 'EQUIPMENT_DOUBLE_BOOKED' })]);
        }
        await prisma.work_order.updateMany({ where: rivals, data: { production_line_id: BigInt(lineId) } });
        const second = await request(app.getHttpServer())
          .get(`/api/production/work-orders/${secondInjection.work_order_id}/resource-recommendations`)
          .set('Cookie', cookie)
          .expect(200);
        // 추천도 같은 판정이라 사용 중이 아니다.
        expect(second.body.equipments).toEqual([expect.objectContaining({ equipmentId: Number(equipment.equipment_id), busy: false })]);
        expect(second.body.molds.map((row: { moldId: number; source: string }) => [row.moldId, row.source])).toEqual([
          [Number(mold.mold_id), 'DEFAULT'],
          [Number(other.mold_id), 'MAPPED'],
          [Number(recentMold.mold_id), 'RECENT'],
        ]);
      } finally {
        await prisma.routing_operation.update({
          where: { routing_operation_id: BigInt(operationIds[0]) },
          data: { equipment_required: false, mold_required: false, standard_cycle_time_sec: null },
        });
      }
    });

    it('23. 의존이 마스터 짝을 그대로 옮기고 두 코드 값이 마스터·기본값이다', async () => {
      const planId = await createPlan('2026-11-04', 40);
      await confirmPlan(planId);

      const workOrders = await workOrdersOf(planId);
      const operationOf = new Map(workOrders.map((row) => [String(row.work_order_id), Number(row.routing_operation_id)]));
      const dependencies = await dependencyRowsOf(workOrders);
      const pairs = dependencies.map((row) => [
        operationOf.get(String(row.predecessor_work_order_id)),
        operationOf.get(String(row.successor_work_order_id)),
      ]);
      // 마스터 `routing_operation_dependency` 는 10→20 · 20→30 이다(픽스처).
      expect(pairs).toEqual(
        expect.arrayContaining([
          [operationIds[0], operationIds[1]],
          [operationIds[1], operationIds[2]],
        ]),
      );
      expect(dependencies.map((row) => row.dependency_type_code)).toEqual(['FINISH_TO_START', 'FINISH_TO_START']);
      expect(dependencies.map((row) => row.required_qty_rule_code)).toEqual([
        'AVAILABLE_GOOD_QTY',
        'AVAILABLE_GOOD_QTY',
      ]);
    });

    it('MES 관리를 끈 공정은 W/O 를 만들지 않고, 의존은 켜진 공정끼리 이은 것만 옮긴다(사용자 2026-12-16)', async () => {
      const [op10, op20, op30] = operationIds.map(BigInt);
      // 픽스처 10→20 · 20→30 은 꺼진 20 에 닿아 빠진다. 켜진 둘을 바로 잇는 10→30 만 남는다.
      const direct = await prisma.routing_operation_dependency.create({ data: { predecessor_operation_id: op10, successor_operation_id: op30 } });
      await prisma.routing_operation.update({ where: { routing_operation_id: op20 }, data: { mes_managed: false } });
      try {
        const planId = await createPlan('2026-11-14', 40);
        await confirmPlan(planId);

        const workOrders = await workOrdersOf(planId);
        expect(workOrders.map((row) => row.routing_operation_id)).toEqual([op10, op30]);
        const dependencies = await dependencyRowsOf(workOrders);
        expect(dependencies.map((row) => [row.predecessor_work_order_id, row.successor_work_order_id])).toEqual([[workOrders[0].work_order_id, workOrders[1].work_order_id]]);
      } finally {
        await prisma.routing_operation.update({ where: { routing_operation_id: op20 }, data: { mes_managed: true } });
        await prisma.routing_operation_dependency.delete({ where: { routing_operation_dependency_id: direct.routing_operation_dependency_id } });
      }
    });

    it('MES 관리 공정이 하나도 없으면 400 LINE_REQUIRED 이고 W/O 를 만들지 않는다', async () => {
      await prisma.routing_operation.updateMany({ where: { routing_id: BigInt(routingId) }, data: { mes_managed: false } });
      try {
        const planId = await createPlan('2026-11-15', 40);
        const response = await request(app.getHttpServer())
          .post(`/api/planning/production-plans/${planId}:confirm`)
          .set('Cookie', cookie)
          .set('Idempotency-Key', randomUUID())
          .set('If-Match', await etagOf(planId))
          .expect(400);

        expect(response.body.errors).toEqual([expect.objectContaining({ field: 'routingId', code: 'LINE_REQUIRED' })]);
        expect(await prisma.work_order.count({ where: { production_plan_id: BigInt(planId) } })).toBe(0);
      } finally {
        await prisma.routing_operation.updateMany({ where: { routing_id: BigInt(routingId) }, data: { mes_managed: true } });
      }
    });

    it('24. 같은 Idempotency-Key 재전송은 work_order 수를 늘리지 않는다', async () => {
      const planId = await createPlan('2026-11-05', 40);
      const version = await etagOf(planId);
      const key = randomUUID();

      const send = () =>
        request(app.getHttpServer())
          .post(`/api/planning/production-plans/${planId}:confirm`)
          .set('Cookie', cookie)
          .set('Idempotency-Key', key)
          .set('If-Match', version)
          .expect(200);
      const first = await send();
      const replay = await send();
      expect(replay.body).toEqual(first.body);

      expect(await workOrdersOf(planId)).toHaveLength(3);
    });

    it('25. 재확정은 400 STATE_LOCKED 이고 If-Match 어긋남은 409 다', async () => {
      const planId = await createPlan('2026-11-06', 40);
      await confirmPlan(planId);
      const version = await etagOf(planId);

      const locked = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${planId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', version)
        .expect(400);
      expect(locked.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });

      const conflict = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${planId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', '99')
        .expect(409);
      expect(conflict.body).toMatchObject({ conflictCause: 'user', code: 'VERSION_CONFLICT' });

      // 전개는 한 번뿐이다 — 막힌 두 요청이 W/O 를 더 만들지 않았다.
      expect(await workOrdersOf(planId)).toHaveLength(3);
    });

    it('26. 공정 0건 Routing 은 400 LINE_REQUIRED — ⭐ 확정된 계획이어도 이 400 이 먼저다', async () => {
      const draftId = await createPlanOn(emptyRoutingId, '2026-11-07');
      const draft = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${draftId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(draftId))
        .expect(400);
      expect(draft.body.errors[0]).toMatchObject({ field: 'routingId', code: 'LINE_REQUIRED' });

      // ⚠ 이 조합(확정 + 공정 0건)을 만들 오퍼레이션이 없다 — 상태만 심는다.
      const confirmedId = await createPlanOn(emptyRoutingId, '2026-11-08');
      await prisma.production_plan.update({
        where: { production_plan_id: BigInt(confirmedId) },
        data: { status_code: 'CONFIRMED' },
      });
      const confirmed = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${confirmedId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(confirmedId))
        .expect(400);
      // ② 가 tx 밖이라 STATE_LOCKED 가 아니라 LINE_REQUIRED 다(§3-7 — 고치지 않는다).
      expect(confirmed.body.errors[0]).toMatchObject({ field: 'routingId', code: 'LINE_REQUIRED' });
    });
  });

  describe('Routing 상태 검사', () => {
    const routingRejected = { field: 'routingId', code: 'INVALID' };

    it.each([
      ['작성중(DRAFT)', 'draft'],
      ['유효 기간이 지난', 'expired'],
      ['다른 품목의', 'otherItem'],
    ] as const)('27. %s Routing 으로 계획을 만들면 400 INVALID', async (_label, key) => {
      const response = await request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: '2026-11-10', plannedQty: 5, uomId, bomId, routingId: unusableRoutingIds[key] })
        .expect(400);
      expect(response.body.errors[0]).toMatchObject(routingRejected);
    });

    it('28. 수정에서 Routing 을 작성중 Rev 로 바꾸면 400 INVALID', async () => {
      const planId = await createPlan('2026-11-11', 5);
      const response = await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(planId))
        .send({ routingId: unusableRoutingIds.draft })
        .expect(400);
      expect(response.body.errors[0]).toMatchObject(routingRejected);
    });

    it('29. 계획 뒤에 Routing 이 폐기되면 — 수량 수정(같은 routingId 재전송 포함)은 되고 확정은 400 INVALID 이며 W/O 가 서지 않는다', async () => {
      const planId = await createPlanOn(unusableRoutingIds.laterObsolete, '2026-11-12');
      await prisma.routing.update({
        where: { routing_id: BigInt(unusableRoutingIds.laterObsolete) },
        data: { status_code: 'OBSOLETE' },
      });

      await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(planId))
        .send({ plannedQty: 6 })
        .expect(200);

      // 전체 본문처럼 같은 routingId 를 다시 실어도 바꾼 것이 아니다 — 검사하지 않는다.
      await request(app.getHttpServer())
        .put(`/api/planning/production-plans/${planId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(planId))
        .send({ plannedQty: 7, routingId: unusableRoutingIds.laterObsolete })
        .expect(200);

      const response = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${planId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(planId))
        .expect(400);
      expect(response.body.errors[0]).toMatchObject(routingRejected);
      expect(await workOrdersOf(planId)).toHaveLength(0);
    });

    it('30. 이미 확정된 계획은 Routing 을 쓸 수 없게 돼도 재확정이 400 STATE_LOCKED 다(Routing 검사가 앞서지 않는다)', async () => {
      const planId = await createPlan('2026-11-13', 5);
      await confirmPlan(planId);
      await prisma.production_plan.update({
        where: { production_plan_id: BigInt(planId) },
        data: { routing_id: BigInt(unusableRoutingIds.draft) },
      });

      const response = await request(app.getHttpServer())
        .post(`/api/planning/production-plans/${planId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(planId))
        .expect(400);
      expect(response.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });
    });
  });

  describe('W/O 계획 시각 — 근무일 하루', () => {
    /** 확정된 계획의 W/O 하나의 계획 창을 ISO 로 돌려준다. */
    async function windowOf(planId: number) {
      const [workOrder] = await workOrdersOf(planId);
      return {
        start: workOrder.planned_start_at?.toISOString(),
        end: workOrder.planned_end_at?.toISOString(),
        shiftId: workOrder.planned_shift_id,
      };
    }

    it('31. 사용 중 교대가 없는 공장은 계획일 08:00 부터 24시간(공장 시각)이고 교대는 비운다', async () => {
      const planId = await createPlan('2026-11-20', 5);
      // 픽스처 교대(09:00 시작)를 잠시 사용 중지한다 — 켜 두면 09:00 부터다.
      await prisma.shift.updateMany({ where: { plant_id: plantId }, data: { is_active: false } });
      try {
        await confirmPlan(planId);
      } finally {
        await prisma.shift.updateMany({ where: { plant_id: plantId }, data: { is_active: true } });
      }

      // Asia/Ho_Chi_Minh = UTC+7 — 현지 08:00 은 UTC 01:00.
      expect(await windowOf(planId)).toEqual({
        start: '2026-11-20T01:00:00.000Z',
        end: '2026-11-21T01:00:00.000Z',
        shiftId: null,
      });
    });

    it('32. 교대가 있으면 가장 이른 «활성» 교대 시작부터 24시간 — 야간을 넘겨도 계획일 하루다', async () => {
      const time = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
      await prisma.shift.createMany({
        data: [
          { plant_id: plantId, shift_code: `${PREFIX}-DAY`, shift_name: '주간', start_time: time('07:00'), end_time: time('19:00') },
          { plant_id: plantId, shift_code: `${PREFIX}-NIGHT`, shift_name: '야간', start_time: time('19:00'), end_time: time('07:00'), crosses_midnight: true },
          { plant_id: plantId, shift_code: `${PREFIX}-OLD`, shift_name: '폐지', start_time: time('05:00'), end_time: time('13:00'), is_active: false },
        ],
      });
      const planId = await createPlan('2026-11-21', 5);
      await confirmPlan(planId);

      expect(await windowOf(planId)).toEqual({
        start: '2026-11-21T00:00:00.000Z',
        end: '2026-11-22T00:00:00.000Z',
        shiftId: null,
      });
    });
  });

  describe('계획 교대 — 라인을 정한 계획은 교대를 가진다(사용자 2026-12-02)', () => {
    let day = 0;
    const nextDate = (): string => `2026-12-${String(day += 1).padStart(2, '0')}`;
    const post = (body: object) => request(app.getHttpServer()).post('/api/planning/production-plans').set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).send({ productionOrderId: orderWId, planDate: nextDate(), plannedQty: 3, uomId, bomId, routingId, ...body });
    const put = async (planId: number, body: object) => request(app.getHttpServer()).put(`/api/planning/production-plans/${planId}`).set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', await etagOf(planId)).send(body);
    const errorsOf = (response: request.Response) => (response.body.errors as { field?: string; code: string }[]).map((error) => [error.field, error.code]);
    const lined = async (): Promise<number> => (await post({ plannedLineId: lineId, plannedShiftId: shiftId }).expect(201)).body.productionPlanId as number;
    const shiftOf = async (code: string): Promise<number> =>
      Number((await prisma.shift.findFirstOrThrow({ where: { plant_id: plantId, shift_code: `${PREFIX}-${code}` } })).shift_id);
    const rowOf = (planId: number) => prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: BigInt(planId) } });

    it('라인과 교대를 함께 보내면 저장되고 조회에 plannedShiftId 가 온다 — 라인 없는 계획에는 키가 없다', async () => {
      const created = await post({ plannedLineId: lineId, plannedShiftId: shiftId }).expect(201);
      expect(validator('POST /planning/production-plans', '201')(created.body)).toBe(true);
      expect(created.body).toMatchObject({ plannedLineId: lineId, plannedShiftId: shiftId });
      const planId = created.body.productionPlanId as number;
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-plans/${planId}`).set('Cookie', cookie).expect(200);
      expect(validator('GET /planning/production-plans/{productionPlanId}')(detail.body)).toBe(true);
      expect(detail.body.plannedShiftId).toBe(shiftId);
      const list = await request(app.getHttpServer()).get('/api/planning/production-plans').set('Cookie', cookie)
        .query({ productionOrderId: orderWId, planDateFrom: created.body.planDate as string, planDateTo: created.body.planDate as string }).expect(200);
      expect((list.body.items as { productionPlanId: number; plannedShiftId?: number }[]).find((row) => row.productionPlanId === planId)?.plannedShiftId).toBe(shiftId);

      const bare = await post({}).expect(201);
      expect('plannedLineId' in bare.body || 'plannedShiftId' in bare.body).toBe(false);
    });

    it('라인이 있는데 교대가 없으면 400 REQUIRED, 라인 없이 교대만 보내면 400 INVALID — 수정은 고친 뒤의 모습으로 본다', async () => {
      expect(errorsOf(await post({ plannedLineId: lineId }).expect(400))).toEqual([['plannedShiftId', 'REQUIRED']]);
      expect(errorsOf(await post({ plannedShiftId: shiftId }).expect(400))).toEqual([['plannedShiftId', 'INVALID']]);

      const bare = (await post({}).expect(201)).body.productionPlanId as number;
      expect(errorsOf((await put(bare, { plannedLineId: lineId })))).toEqual([['plannedShiftId', 'REQUIRED']]);
      expect(errorsOf((await put(bare, { plannedShiftId: shiftId })))).toEqual([['plannedShiftId', 'INVALID']]);
      // 라인과 교대를 함께 보내면 붙는다.
      expect((await put(bare, { plannedLineId: lineId, plannedShiftId: shiftId })).body).toMatchObject({ plannedLineId: lineId, plannedShiftId: shiftId });

      const planId = await lined();
      expect(errorsOf((await put(planId, { plannedShiftId: null })))).toEqual([['plannedShiftId', 'REQUIRED']]);
      // 거부된 수정은 아무것도 바꾸지 않는다.
      expect(await rowOf(planId)).toMatchObject({ planned_line_id: BigInt(lineId), planned_shift_id: BigInt(shiftId), version_no: 1 });
    });

    it('다른 공장 교대·사용 중지 교대는 400 INVALID — 고치지 않고 다시 보낸 교대는 통과', async () => {
      const [old, night] = [await shiftOf('OLD'), await shiftOf('NIGHT')];
      for (const bad of [foreignShiftId, old, 999999999]) {
        expect(errorsOf(await post({ plannedLineId: lineId, plannedShiftId: bad }).expect(400))).toEqual([['plannedShiftId', 'INVALID']]);
      }
      const planId = await lined();
      // 저장한 뒤 그 교대가 사용 중지됐다 — 전체 본문을 다시 보내는 화면이 수량만 고친다.
      await prisma.shift.update({ where: { shift_id: BigInt(shiftId) }, data: { is_active: false } });
      try {
        const resent = await put(planId, { plannedQty: 4, plannedLineId: lineId, plannedShiftId: shiftId });
        expect([resent.status, resent.body.plannedQty, resent.body.plannedShiftId]).toEqual([200, 4, shiftId]);
        // 라인만 바꾸는 수정도 교대는 바꾼 것이 아니다.
        const line2 = Number((await prisma.production_line.create({ data: { plant_id: plantId, line_code: `${PREFIX}-LN2`, line_name: '계획조회검사둘째라인' } })).production_line_id);
        const moved = await put(planId, { plannedLineId: line2, plannedShiftId: shiftId });
        expect([moved.status, moved.body.plannedLineId, moved.body.plannedShiftId]).toEqual([200, line2, shiftId]);
        // 사용 중지된 교대로 «바꾸는» 것은 막는다.
        expect(errorsOf(await put(planId, { plannedShiftId: old }))).toEqual([['plannedShiftId', 'INVALID']]);
        expect(errorsOf(await post({ plannedLineId: lineId, plannedShiftId: shiftId }).expect(400))).toEqual([['plannedShiftId', 'INVALID']]);
      } finally {
        await prisma.shift.update({ where: { shift_id: BigInt(shiftId) }, data: { is_active: true } });
      }
      expect((await put(planId, { plannedLineId: lineId, plannedShiftId: night })).body).toMatchObject({ plannedLineId: lineId, plannedShiftId: night });
    });

    it('수정으로 라인을 비우면 교대도 비워진다 — 비우면서 교대를 보내면 400 INVALID', async () => {
      const planId = await lined();
      expect(errorsOf(await put(planId, { plannedLineId: null, plannedShiftId: shiftId }))).toEqual([['plannedShiftId', 'INVALID']]);
      const cleared = await put(planId, { plannedLineId: null });
      expect(cleared.status).toBe(200);
      expect('plannedLineId' in cleared.body || 'plannedShiftId' in cleared.body).toBe(false);
      expect(await rowOf(planId)).toMatchObject({ planned_line_id: null, planned_shift_id: null });
    });

    it('계획 Routing 공정의 유형에 쓰는 교대만 — 그 유형 교대가 생기면 공통 교대는 400, 저장된 교대를 다시 보내는 것은 통과 (사용자 결정 2026-12-16)', async () => {
      // 픽스처 Routing 의 공정은 MOLDING 이다.
      const typed = (code: string, processTypeCode: string) => prisma.shift.create({ data: {
        plant_id: plantId, shift_code: `${PREFIX}-${code}`, shift_name: code, process_type_code: processTypeCode,
        start_time: new Date('1970-01-01T09:00:00.000Z'), end_time: new Date('1970-01-01T21:00:00.000Z'),
      } });
      const assembly = Number((await typed('ASM', 'ASSEMBLY')).shift_id);
      let molding = 0;
      try {
        expect(errorsOf(await post({ plannedLineId: lineId, plannedShiftId: assembly }).expect(400))).toEqual([['plannedShiftId', 'INVALID']]);
        const planId = await lined();

        molding = Number((await typed('MLD', 'MOLDING')).shift_id);
        expect(errorsOf(await post({ plannedLineId: lineId, plannedShiftId: shiftId }).expect(400))).toEqual([['plannedShiftId', 'INVALID']]);
        await post({ plannedLineId: lineId, plannedShiftId: molding }).expect(201);
        // 유형 교대가 생기기 전에 저장한 공통 교대 — 다시 보내면 바꾼 것이 아니다. 바꾸는 것은 막는다.
        const resent = await put(planId, { plannedQty: 4, plannedLineId: lineId, plannedShiftId: shiftId });
        expect([resent.status, resent.body.plannedShiftId]).toEqual([200, shiftId]);
        expect(errorsOf(await put(planId, { plannedShiftId: assembly }))).toEqual([['plannedShiftId', 'INVALID']]);
        expect((await put(planId, { plannedShiftId: molding })).body).toMatchObject({ plannedShiftId: molding });
      } finally {
        await prisma.shift.updateMany({ where: { shift_id: { in: [assembly, molding].filter(Boolean).map(BigInt) } }, data: { is_active: false } });
      }
    });

    it('계획이 쓰는 교대는 코드를 바꾸지 못한다', async () => {
      const shifts = app.get(ShiftService);
      const free = await prisma.shift.create({
        data: { plant_id: plantId, shift_code: `${PREFIX}-FREE`, shift_name: '안쓰는', start_time: new Date('1970-01-01T10:00:00.000Z'), end_time: new Date('1970-01-01T22:00:00.000Z') },
      });
      const freeId = Number(free.shift_id);
      const body = { shiftName: '안쓰는', startTime: '10:00:00', endTime: '22:00:00' };
      expect((await shifts.get(freeId)).editability).toMatchObject({ codeEditable: true, referenceCount: 0 });

      await post({ plannedLineId: lineId, plannedShiftId: freeId }).expect(201);
      expect((await shifts.get(freeId)).editability).toMatchObject({ codeEditable: false, reason: 'REFERENCED', referenceCount: 1 });
      const refused = await shifts.update(undefined, freeId, free.version_no, { ...body, shiftCode: `${PREFIX}-FREE2` }).catch((error: unknown) => error);
      expect((refused as { getResponse: () => { errors: { field: string; code: string }[] } }).getResponse().errors).toMatchObject([{ field: 'shiftCode', code: 'INVALID' }]);
      expect((await prisma.shift.findUniqueOrThrow({ where: { shift_id: free.shift_id } })).shift_code).toBe(`${PREFIX}-FREE`);
    });
  });

  describe('W/O 에 계획 교대 잇기(사용자 2026-12-02)', () => {
    const D = (day: number): string => `2027-03-${String(day).padStart(2, '0')}`;
    const confirmed = async (planDate: string, plannedShiftId: number, plannedQty = 5) => {
      const created = await request(app.getHttpServer()).post('/api/planning/production-plans').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate, plannedQty, uomId, bomId, routingId, plannedLineId: lineId, plannedShiftId }).expect(201);
      await confirmPlan(created.body.productionPlanId as number);
      return (await workOrdersOf(created.body.productionPlanId as number))
        .map((workOrder) => [Number(workOrder.planned_shift_id), workOrder.planned_start_at?.toISOString(), workOrder.planned_end_at?.toISOString()]);
    };

    it('교대가 있는 계획을 확정하면 W/O 의 교대와 시각이 그 교대다 — 근무일 하루(07:00 부터 24시간)가 아니다', async () => {
      // 픽스처 교대 09:00~21:00(공장 시각 +07:00) — 가장 이른 활성 교대는 07:00 주간이다.
      expect(await confirmed(D(1), shiftId)).toEqual(Array.from({ length: 3 }, () => [shiftId, `${D(1)}T02:00:00.000Z`, `${D(1)}T14:00:00.000Z`]));
    });

    it('야간 교대는 다음 날 끝난다', async () => {
      const night = Number((await prisma.shift.findFirstOrThrow({ where: { plant_id: plantId, shift_code: `${PREFIX}-NIGHT` } })).shift_id);
      // 야간 19:00~07:00.
      expect(await confirmed(D(2), night)).toEqual(Array.from({ length: 3 }, () => [night, `${D(2)}T12:00:00.000Z`, `${D(3)}T00:00:00.000Z`]));
    });

    it('표준 C/T 가 있는 공정도 교대 시작~끝이다 — 예상 소요시간으로 줄이거나 늘이지 않는다(사용자 2026-12-02)', async () => {
      // 수량 5 × 60초 = 5분 · 5 × 10시간 = 50시간(교대 12시간을 넘는다) — 둘 다 교대 창 그대로다.
      try {
        for (const [cycleTime, day] of [[60, D(4)], [36_000, D(6)]] as const) {
          await prisma.routing_operation.update({ where: { routing_operation_id: BigInt(operationIds[0]) }, data: { standard_cycle_time_sec: cycleTime } });
          expect(await confirmed(day, shiftId)).toEqual(Array.from({ length: 3 }, () => [shiftId, `${day}T02:00:00.000Z`, `${day}T14:00:00.000Z`]));
        }
      } finally {
        await prisma.routing_operation.update({ where: { routing_operation_id: BigInt(operationIds[0]) }, data: { standard_cycle_time_sec: null } });
      }
    });

    it('저장한 뒤 사용 중지된 교대여도 확정은 그 교대의 시각을 쓴다', async () => {
      const created = await request(app.getHttpServer()).post('/api/planning/production-plans').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ productionOrderId: orderWId, planDate: D(5), plannedQty: 5, uomId, bomId, routingId, plannedLineId: lineId, plannedShiftId: shiftId }).expect(201);
      const planId = created.body.productionPlanId as number;
      await prisma.shift.update({ where: { shift_id: BigInt(shiftId) }, data: { is_active: false } });
      try {
        await confirmPlan(planId);
      } finally {
        await prisma.shift.update({ where: { shift_id: BigInt(shiftId) }, data: { is_active: true } });
      }
      const [workOrder] = await workOrdersOf(planId);
      expect([Number(workOrder.planned_shift_id), workOrder.planned_start_at?.toISOString()]).toEqual([shiftId, `${D(5)}T02:00:00.000Z`]);
    });
  });

  describe('한 라인·날·교대에 계획 여럿 — 만드는 순서(사용자 2026-12-29)', () => {
    const D = (day: number): string => `2027-02-${String(day).padStart(2, '0')}`;
    let night = 0;
    const orderOf = async (key: string): Promise<number> => {
      const base = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      return Number((await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-PO-SL-${key}`, business_unit_id: base.business_unit_id, plant_id: base.plant_id, item_id: base.item_id,
        order_qty: 1000, uom_id: base.uom_id, status_code: 'RECEIVED',
      } })).production_order_id);
    };
    const post = (planDate: string, body: object = {}, productionOrderId = orderWId) => request(app.getHttpServer()).post('/api/planning/production-plans')
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ productionOrderId, planDate, plannedQty: 1, uomId, bomId, routingId, plannedLineId: lineId, plannedShiftId: shiftId, ...body });
    const put = async (planId: number, body: object) => request(app.getHttpServer()).put(`/api/planning/production-plans/${planId}`).set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', await etagOf(planId)).send(body);
    const created = async (planDate: string, body: object = {}, order = orderWId): Promise<{ productionPlanId: number; lineSequenceNo?: number }> =>
      (await post(planDate, body, order).expect(201)).body;
    const errorsOf = (response: request.Response) => [response.status, response.body.errors?.map((error: { field: string; code: string }) => [error.field, error.code])];

    beforeAll(async () => {
      night = Number((await prisma.shift.findFirstOrThrow({ where: { plant_id: plantId, shift_code: `${PREFIX}-NIGHT` } })).shift_id);
    });

    it('같은 라인·날·교대에 등록한 차례로 번호를 받고, 날·교대가 다르면 1번부터다 — 모두 확정된다', async () => {
      const other = await orderOf('A');
      const plans = [await created(D(1)), await created(D(1), {}, other), await created(D(1))];
      expect(plans.map((plan) => plan.lineSequenceNo)).toEqual([1, 2, 3]);
      expect((await created(D(1), { plannedShiftId: night })).lineSequenceNo).toBe(1);
      expect((await created(D(2))).lineSequenceNo).toBe(1);
      expect(await created(D(1), { plannedLineId: undefined, plannedShiftId: undefined })).not.toHaveProperty('lineSequenceNo');
      for (const plan of plans) expect((await confirmPlan(plan.productionPlanId)).body.statusCode).toBe('CONFIRMED');
    });

    it('준비 시간은 정한 값만 싣고, 생략하면 그대로 두고 null 이면 자동으로 되돌린다 — 0 은 「준비 없음」이라 자동과 다르다', async () => {
      expect(await created(D(20))).not.toHaveProperty('setupMinutes');
      const plan = await created(D(20), { setupMinutes: 120 });
      expect(plan).toMatchObject({ setupMinutes: 120 });
      expect((await put(plan.productionPlanId, { remarks: '메모' })).body).toMatchObject({ setupMinutes: 120 });
      expect((await put(plan.productionPlanId, { setupMinutes: 0 })).body).toMatchObject({ setupMinutes: 0 });
      expect((await put(plan.productionPlanId, { setupMinutes: null })).body).not.toHaveProperty('setupMinutes');
      expect((await post(D(20), { setupMinutes: 1441 })).status).toBe(400);
    });

    it('번호를 골라 넣을 수 있고, 다른 계획이 쓰는 번호와 라인 없는 계획의 번호는 400 이다', async () => {
      await created(D(3));
      expect((await created(D(3), { lineSequenceNo: 5 })).lineSequenceNo).toBe(5);
      expect((await created(D(3))).lineSequenceNo).toBe(6);
      expect(errorsOf(await post(D(3), { lineSequenceNo: 5 }))).toEqual([400, [['lineSequenceNo', 'UNIQUE_VIOLATION']]]);
      expect(errorsOf(await post(D(3), { plannedLineId: undefined, plannedShiftId: undefined, lineSequenceNo: 1 }))).toEqual([400, [['lineSequenceNo', 'INVALID']]]);
    });

    it('수정 — 날을 옮기면 새 자리의 맨 뒤로, 자리를 안 옮기면 번호를 지키고, 라인을 비우면 번호도 빈다', async () => {
      await created(D(4));
      const second = await created(D(4));
      const mover = await created(D(5));
      const stay = await put(second.productionPlanId, { plannedQty: 2, planDate: D(4), plannedLineId: lineId, plannedShiftId: shiftId });
      expect([stay.status, stay.body.lineSequenceNo]).toEqual([200, 2]);
      expect((await put(mover.productionPlanId, { planDate: D(4) })).body.lineSequenceNo).toBe(3);
      expect(errorsOf(await put(mover.productionPlanId, { lineSequenceNo: 2 }))).toEqual([400, [['lineSequenceNo', 'UNIQUE_VIOLATION']]]);
      expect((await put(mover.productionPlanId, { lineSequenceNo: 9 })).body.lineSequenceNo).toBe(9);
      expect((await put(mover.productionPlanId, { plannedLineId: null })).body).not.toHaveProperty('lineSequenceNo');
    });

    it('순서가 생기기 전 계획도 자리로 세어 새 계획은 그 뒤에 서고, 취소된 ERP W/O 의 계획은 세지 않는다', async () => {
      const old = await created(D(6));
      await prisma.production_plan.update({ where: { production_plan_id: BigInt(old.productionPlanId) }, data: { line_sequence_no: null } });
      expect((await created(D(6))).lineSequenceNo).toBe(2);

      const dead = await orderOf('C');
      await created(D(7), {}, dead);
      await prisma.production_order.update({ where: { production_order_id: BigInt(dead) }, data: { status_code: 'CANCELLED' } });
      expect((await created(D(7))).lineSequenceNo).toBe(1);
    });

    describe('순서 바꾸기', () => {
      const reorder = (planDate: string, productionPlanIds: number[], as = cookie) => request(app.getHttpServer()).post('/api/planning/production-plans:reorder')
        .set('Cookie', as).set('Idempotency-Key', randomUUID()).send({ plannedLineId: lineId, planDate, plannedShiftId: shiftId, productionPlanIds });
      const ofDay = async (planDate: string) => (await prisma.production_plan.findMany({
        where: { planned_line_id: BigInt(lineId), planned_shift_id: BigInt(shiftId), plan_date: new Date(`${planDate}T00:00:00.000Z`) }, orderBy: { production_plan_id: 'asc' },
      })).map((plan) => [Number(plan.production_plan_id), plan.line_sequence_no, plan.version_no]);

      it('본문 차례로 1번부터 다시 매긴다 — 확정한 계획도 옮기고, 번호가 바뀐 계획만 판이 오른다', async () => {
        const [a, b, c] = [await created(D(13)), await created(D(13)), await created(D(13))].map((plan) => plan.productionPlanId);
        await confirmPlan(b);
        const response = await reorder(D(13), [b, a, c]).expect(200);
        expect(validator('POST /planning/production-plans:reorder', '200')(response.body)).toBe(true);
        expect(response.body.items.map((plan: { productionPlanId: number; lineSequenceNo: number }) => [plan.productionPlanId, plan.lineSequenceNo])).toEqual([[b, 1], [a, 2], [c, 3]]);
        expect(await ofDay(D(13))).toEqual([[a, 2, 2], [b, 1, 3], [c, 3, 1]]);
      });

      it('그 자리의 계획 전부가 아니면 409, 두 번 실었거나 없는 계획이면 400 이고 아무것도 바꾸지 않는다', async () => {
        const [a, b] = [await created(D(14)), await created(D(14))].map((plan) => plan.productionPlanId);
        const elsewhere = (await created(D(15))).productionPlanId;
        const before = await ofDay(D(14));
        for (const ids of [[b], [b, a, elsewhere], [b, elsewhere]]) {
          expect((await reorder(D(14), ids).expect(409)).body).toMatchObject({ code: 'VERSION_CONFLICT', conflictCause: 'user' });
        }
        for (const ids of [[b, a, b], [b, a, 999_999_999]]) expect(errorsOf(await reorder(D(14), ids))).toEqual([400, [['productionPlanIds', 'INVALID']]]);
        expect(await ofDay(D(14))).toEqual(before);
      });

      /** 앞 트랜잭션이 붙든 채 보낸 순서 바꾸기가 잠금에서 기다릴 때까지 — 끝나 버리면 기다리지 않은 것이다. */
      const waitsForLock = async (sent: Promise<unknown>): Promise<boolean> => {
        let done = false;
        void sent.then(() => { done = true; });
        for (let i = 0; i < 100 && !done; i += 1) {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: bigint }[]>`
            SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (waiting > 0n) return true;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return false;
      };
      const slotOf = (planDate: string) => ({ lineId: BigInt(lineId), planDate: new Date(`${planDate}T00:00:00.000Z`), shiftId: BigInt(shiftId) });

      it('⭐ 같은 자리에 넣는 중인 계획이 있으면 기다렸다가 409 — 그 계획을 빼고 매기지 않는다', async () => {
        const [a, b, c] = [await created(D(16)), await created(D(16)), await created(D(17))].map((plan) => plan.productionPlanId);
        const sent = await prisma.$transaction(async (tx) => {
          await lockSlot(tx, slotOf(D(16)));
          await tx.production_plan.update({ where: { production_plan_id: BigInt(c) }, data: { plan_date: new Date(`${D(16)}T00:00:00.000Z`), line_sequence_no: 3 } });
          const pending = reorder(D(16), [b, a]).then((response) => response);
          expect(await waitsForLock(pending)).toBe(true);
          return { pending };
        }, { timeout: 15_000 });
        expect((await sent.pending).status).toBe(409);
      });

      it('⭐ 고치는 중인 계획을 기다리는 동안 자리를 붙들지 않는다 — 서로 기다리다 멈추지 않는다', async () => {
        const [a, b] = [await created(D(18)), await created(D(18))].map((plan) => plan.productionPlanId);
        const sent = await prisma.$transaction(async (tx) => {
          // 계획 수정(PUT)과 같은 차례 — 계획 행을 잠그고 나서 자리를 잠근다.
          await lockPlan(tx, a);
          const pending = reorder(D(18), [b, a]).then((response) => response);
          expect(await waitsForLock(pending)).toBe(true);
          await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
          await lockSlot(tx, slotOf(D(18)));
          return { pending };
        }, { timeout: 15_000 });
        expect((await sent.pending).status).toBe(200);
      });
    });

    it('⭐ 같은 자리에 동시에 5건을 등록해도 번호가 겹치지 않는다 — ERP W/O 가 서로 달라도', async () => {
      const orders = await Promise.all(['R1', 'R2', 'R3', 'R4', 'R5'].map((key) => orderOf(key)));
      const plans = await Promise.all(orders.map((order) => created(D(11), {}, order)));
      expect(plans.map((plan) => plan.lineSequenceNo).sort()).toEqual([1, 2, 3, 4, 5]);
    });
  });

  describe('목록 거르기 — 공장·라인·교대 · ERP W/O 번호(사용자 2026-12-02)', () => {
    const DAY = '2027-04-01';
    const post = (body: object) => request(app.getHttpServer()).post('/api/planning/production-plans').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderWId, planDate: DAY, plannedQty: 1, uomId, bomId, routingId, ...body });
    const list = (query: object) => request(app.getHttpServer()).get('/api/planning/production-plans').set('Cookie', cookie)
      .query({ planDateFrom: DAY, planDateTo: DAY, size: 200, ...query });
    const idsOf = async (query: object): Promise<number[]> =>
      ((await list(query).expect(200)).body.items as { productionPlanId: number }[]).map((row) => row.productionPlanId).sort((a, b) => a - b);

    it('공장·라인·교대로 걸러진다 — 라인·날·교대를 함께 주면 한 칸의 계획이다', async () => {
      const night = Number((await prisma.shift.findFirstOrThrow({ where: { plant_id: plantId, shift_code: `${PREFIX}-NIGHT` } })).shift_id);
      const onDay = (await post({ plannedLineId: lineId, plannedShiftId: shiftId }).expect(201)).body.productionPlanId as number;
      const onNight = (await post({ plannedLineId: lineId, plannedShiftId: night }).expect(201)).body.productionPlanId as number;
      const noLine = (await post({}).expect(201)).body.productionPlanId as number;
      // 다른 공장의 계획 — API 는 품목·Routing 이 그 공장 것이어야 해 직접 넣는다.
      const otherPlant = await prisma.plant.findFirstOrThrow({ where: { plant_code: `${PREFIX}-PX` } });
      const base = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      const otherOrder = await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-PO-PX`, business_unit_id: base.business_unit_id, plant_id: otherPlant.plant_id, item_id: base.item_id,
        order_qty: 10, uom_id: base.uom_id, status_code: 'RECEIVED',
      } });
      const elsewhere = Number((await prisma.production_plan.create({ data: {
        production_order_id: otherOrder.production_order_id, plan_no: `${PREFIX}-PP-PX`, plan_date: new Date(`${DAY}T00:00:00.000Z`), planned_qty: 1,
        uom_id: BigInt(uomId), bom_id: BigInt(bomId), routing_id: BigInt(routingId), status_code: 'DRAFT',
      } })).production_plan_id);
      const sorted = (...ids: number[]): number[] => [...ids].sort((a, b) => a - b);

      const all = await list({}).expect(200);
      expect(validator('GET /planning/production-plans')(all.body)).toBe(true);
      expect(await idsOf({})).toEqual(sorted(onDay, onNight, noLine, elsewhere));
      expect(await idsOf({ plantId: Number(plantId) })).toEqual(sorted(onDay, onNight, noLine));
      expect(await idsOf({ plantId: Number(otherPlant.plant_id) })).toEqual([elsewhere]);
      expect(await idsOf({ plannedLineId: lineId })).toEqual(sorted(onDay, onNight));
      expect(await idsOf({ plannedShiftId: night })).toEqual([onNight]);
      expect(await idsOf({ plantId: Number(plantId), plannedLineId: lineId, plannedShiftId: shiftId })).toEqual([onDay]);
      // 조건이 서로 어긋나면 빈 목록이다.
      expect(await idsOf({ plantId: Number(otherPlant.plant_id), plannedLineId: lineId })).toEqual([]);
    });

    it('응답에 ERP W/O 번호가 온다 — 등록·단건·목록', async () => {
      const created = await post({}).expect(201);
      expect(validator('POST /planning/production-plans', '201')(created.body)).toBe(true);
      expect(created.body.productionOrderNo).toBe(`${PREFIX}-PO-W`);
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-plans/${created.body.productionPlanId as number}`).set('Cookie', cookie).expect(200);
      expect(detail.body.productionOrderNo).toBe(`${PREFIX}-PO-W`);
      const rows = (await list({}).expect(200)).body.items as { productionOrderId: number; productionOrderNo: string }[];
      const numbers = new Map((await prisma.production_order.findMany({ where: { production_order_id: { in: rows.map((row) => BigInt(row.productionOrderId)) } } }))
        .map((order) => [Number(order.production_order_id), order.production_order_no]));
      // 다른 공장 ERP W/O 의 계획도 자기 번호를 싣는다.
      expect(rows.map((row) => row.productionOrderNo)).toEqual(rows.map((row) => numbers.get(row.productionOrderId)));
      expect(new Set(rows.map((row) => row.productionOrderNo)).size).toBeGreaterThan(1);
    });

    it('S-2 계획 줄에 ERP W/O 상태 · 내부 여부 · 품목과 「W/O 가 모두 취소됨」이 온다 — W/O 가 하나라도 살아 있으면 false', async () => {
      const day = '2027-04-02';
      const planId = (await post({ planDate: day, plannedLineId: lineId, plannedShiftId: shiftId }).expect(201)).body.productionPlanId as number;
      const row = async () => {
        const listed = await list({ planDateFrom: day, planDateTo: day }).expect(200);
        expect(validator('GET /planning/production-plans')(listed.body)).toBe(true);
        return (listed.body.items as { productionPlanId: number; allWorkOrdersCancelled: boolean }[]).find((item) => item.productionPlanId === planId);
      };
      const item = await prisma.item.findFirstOrThrow({ where: { item_code: `${PREFIX}-IT` } });
      expect(await row()).toMatchObject({
        productionOrderNo: `${PREFIX}-PO-W`, productionOrderStatusCode: 'RECEIVED', isMesInternal: false, erpOrderNo: null,
        itemId: Number(item.item_id), itemCode: `${PREFIX}-IT`, itemName: '계획조회검사품목', itemNameKo: null, itemNameVi: 'Hàng kế hoạch',
        allWorkOrdersCancelled: false,
      });

      await confirmPlan(planId);
      const [first] = await workOrdersOf(planId);
      await prisma.work_order.update({ where: { work_order_id: first.work_order_id }, data: { status_code: 'CANCELLED' } });
      expect((await row())?.allWorkOrdersCancelled).toBe(false);
      await prisma.work_order.updateMany({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'CANCELLED' } });
      expect((await row())?.allWorkOrdersCancelled).toBe(true);
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-plans/${planId}`).set('Cookie', cookie).expect(200);
      expect(detail.body).toMatchObject({ allWorkOrdersCancelled: true, itemCode: `${PREFIX}-IT` });
    });
  });

  describe('잔량 · 부분 확정 · 오더 수량 초과 차단', () => {
    let seq = 0;

    /** 이 describe 전용 ERP W/O — 다른 단언과 계획 수가 섞이지 않는다. */
    async function makeOrder(orderQty: number, extra: Record<string, unknown> = {}): Promise<number> {
      seq += 1;
      const base = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      const created = await prisma.production_order.create({
        data: {
          production_order_no: `${PREFIX}-Q${String(seq).padStart(2, '0')}`,
          business_unit_id: base.business_unit_id,
          plant_id: base.plant_id,
          item_id: base.item_id,
          order_qty: orderQty,
          uom_id: base.uom_id,
          status_code: 'RECEIVED',
          ...extra,
        },
      });
      return Number(created.production_order_id);
    }

    const createPlan = (productionOrderId: number, plannedQty: number) =>
      request(app.getHttpServer())
        .post('/api/planning/production-plans')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ productionOrderId, planDate: '2026-10-05', plannedQty, uomId, bomId, routingId });

    const updateQty = async (productionPlanId: number, plannedQty: number) =>
      request(app.getHttpServer())
        .put(`/api/planning/production-plans/${productionPlanId}`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(productionPlanId))
        .send({ plannedQty });

    const confirmRaw = async (productionPlanId: number) =>
      request(app.getHttpServer())
        .post(`/api/planning/production-plans/${productionPlanId}:confirm`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', await etagOf(productionPlanId));

    const orderOf = async (productionOrderId: number) =>
      (await request(app.getHttpServer()).get(`/api/planning/production-orders/${productionOrderId}`).set('Cookie', cookie).expect(200)).body as Record<string, unknown>;

    const exceeded = (response: request.Response, fieldName: string | undefined) => {
      expect(response.status).toBe(400);
      expect(response.body.errors[0]).toMatchObject({
        scope: fieldName === undefined ? 'screen' : 'field',
        ...(fieldName === undefined ? {} : { field: fieldName }),
        code: 'PLAN_QTY_EXCEEDS_ORDER',
      });
    };

    it('등록은 확정 + 작성 + 이번 수량이 오더량을 넘으면 400 이고, 딱 채우면 된다', async () => {
      const orderId = await makeOrder(100);
      expect((await createPlan(orderId, 60)).status).toBe(201);

      exceeded(await createPlan(orderId, 41), 'plannedQty');
      expect((await createPlan(orderId, 40)).status).toBe(201);
      exceeded(await createPlan(orderId, 1), 'plannedQty');
    });

    it('수정은 수량을 «늘려» 넘을 때만 400 이다 — 같은 값·줄이기·다른 칸 수정은 된다', async () => {
      const orderId = await makeOrder(100);
      const first = (await createPlan(orderId, 60)).body.productionPlanId as number;
      await createPlan(orderId, 30);

      exceeded(await updateQty(first, 71), 'plannedQty');
      expect((await updateQty(first, 70)).status).toBe(200);
      expect((await updateQty(first, 70)).status).toBe(200);
      expect((await updateQty(first, 20)).status).toBe(200);
    });

    it('아직 넘는 상태로 줄이는 수정은 된다 — 늘리는 수정은 400 이고, 확정은 다 줄인 뒤에야 된다', async () => {
      const orderId = await makeOrder(100);
      const planId = (await createPlan(orderId, 100)).body.productionPlanId as number;
      await prisma.production_order.update({ where: { production_order_id: BigInt(orderId) }, data: { order_qty: 60 } });

      exceeded(await updateQty(planId, 110), 'plannedQty');
      expect((await updateQty(planId, 80)).status).toBe(200);
      exceeded(await confirmRaw(planId), undefined);
      expect((await updateQty(planId, 60)).status).toBe(200);
      expect((await confirmRaw(planId)).status).toBe(200);
    });

    it('오더 수량이 줄어 이미 넘은 작성중 계획은 확정이 400 이고, 계획을 줄이면 확정된다', async () => {
      const orderId = await makeOrder(100);
      const planId = (await createPlan(orderId, 100)).body.productionPlanId as number;
      await prisma.production_order.update({ where: { production_order_id: BigInt(orderId) }, data: { order_qty: 80 } });

      exceeded(await confirmRaw(planId), undefined);
      expect((await updateQty(planId, 80)).status).toBe(200);
      expect((await confirmRaw(planId)).status).toBe(200);
    });

    it('동시에 등록해도 합계가 오더량을 넘지 않는다', async () => {
      const orderId = await makeOrder(100);
      const responses = await Promise.all([1, 2, 3, 4, 5].map(() => createPlan(orderId, 30)));

      expect(responses.filter((response) => response.status === 201)).toHaveLength(3);
      responses.filter((response) => response.status !== 201).forEach((response) => exceeded(response, 'plannedQty'));
      const sum = await prisma.production_plan.aggregate({ where: { production_order_id: BigInt(orderId) }, _sum: { planned_qty: true } });
      expect(Number(sum._sum.planned_qty)).toBe(90);
    });

    // 잠금이 없으면 동시 요청이 같은 합계를 읽고 모두 통과하므로 확률적으로만 드러난다 — 라운드를 반복한다.
    const ROUNDS = 5;

    it('동시에 수량을 늘려도 합계가 오더량을 넘지 않는다 — 수정 5건 중 3건만 통과한다', async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const orderId = await makeOrder(100);
        const planIds: number[] = [];
        for (let i = 0; i < 5; i += 1) planIds.push((await createPlan(orderId, 10)).body.productionPlanId as number);
        const etags = await Promise.all(planIds.map((id) => etagOf(id)));

        const responses = await Promise.all(
          planIds.map((id, i) =>
            request(app.getHttpServer())
              .put(`/api/planning/production-plans/${id}`)
              .set('Cookie', cookie)
              .set('Idempotency-Key', randomUUID())
              .set('If-Match', etags[i])
              .send({ plannedQty: 25 }),
          ),
        );

        expect(responses.filter((response) => response.status === 200)).toHaveLength(3);
        responses.filter((response) => response.status !== 200).forEach((response) => exceeded(response, 'plannedQty'));
        const sum = await prisma.production_plan.aggregate({ where: { production_order_id: BigInt(orderId) }, _sum: { planned_qty: true } });
        expect(Number(sum._sum.planned_qty)).toBe(95);
      }
    });

    it('확정·수정·등록이 동시에 와도 합계가 오더량을 넘지 않는다 — 각각은 들어가지만 둘은 안 들어간다', async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const orderId = await makeOrder(100);
        const a = (await createPlan(orderId, 40)).body.productionPlanId as number;
        const b = (await createPlan(orderId, 40)).body.productionPlanId as number;
        const [etagA, etagB] = [await etagOf(a), await etagOf(b)];

        // 수정(+20)과 등록(+20)은 각각 100 을 채우지만 함께는 120 이다. 확정은 합계를 바꾸지 않아 늘 통과한다.
        const [confirmed, updated, created] = await Promise.all([
          request(app.getHttpServer())
            .post(`/api/planning/production-plans/${a}:confirm`)
            .set('Cookie', cookie)
            .set('Idempotency-Key', randomUUID())
            .set('If-Match', etagA),
          request(app.getHttpServer())
            .put(`/api/planning/production-plans/${b}`)
            .set('Cookie', cookie)
            .set('Idempotency-Key', randomUUID())
            .set('If-Match', etagB)
            .send({ plannedQty: 60 }),
          createPlan(orderId, 20),
        ]);

        expect(confirmed.status).toBe(200);
        expect([updated.status === 200, created.status === 201].filter(Boolean)).toHaveLength(1);
        const failed = updated.status === 200 ? created : updated;
        exceeded(failed, 'plannedQty');
        const sum = await prisma.production_plan.aggregate({ where: { production_order_id: BigInt(orderId) }, _sum: { planned_qty: true } });
        expect(Number(sum._sum.planned_qty)).toBe(100);
      }
    });

    it('일부 수량만 확정하면 잔량과 계획 상태가 목록·단건에 나오고 계획 상태 조건이 같은 판정으로 거른다', async () => {
      const none = await makeOrder(100);
      const part = await makeOrder(100);
      const full = await makeOrder(100);
      const planId = (await createPlan(part, 60)).body.productionPlanId as number;
      await confirmRaw(planId).then((response) => expect(response.status).toBe(200));
      await createPlan(full, 100);

      expect(await orderOf(none)).toMatchObject({ confirmedPlanQty: 0, draftPlanQty: 0, remainingQty: 100, planStatusCode: 'UNPLANNED' });
      expect(await orderOf(part)).toMatchObject({ confirmedPlanQty: 60, draftPlanQty: 0, remainingQty: 40, planStatusCode: 'PARTIAL' });
      expect(await orderOf(full)).toMatchObject({ confirmedPlanQty: 0, draftPlanQty: 100, remainingQty: 0, planStatusCode: 'PLANNED' });

      for (const [planStatusCode, expected] of [['UNPLANNED', none], ['PARTIAL', part], ['PLANNED', full]] as const) {
        const response = await request(app.getHttpServer())
          .get('/api/planning/production-orders')
          .query({ q: `${PREFIX}-Q`, planStatusCode })
          .set('Cookie', cookie)
          .expect(200);
        const rows = response.body.items as { productionOrderId: number; planStatusCode: string }[];
        expect(rows.map((row) => row.productionOrderId)).toContain(expected);
        expect(rows.every((row) => row.planStatusCode === planStatusCode)).toBe(true);
        expect(validator('GET /planning/production-orders')(response.body)).toBe(true);
      }
      await request(app.getHttpServer()).get('/api/planning/production-orders').query({ planStatusCode: 'DONE' }).set('Cookie', cookie).expect(400);
    });

    it('W/O 를 모두 취소한 확정 계획의 수량은 확정 계획량에서 빠지고 자동 계획 DONE 도 풀린다', async () => {
      const orderId = await makeOrder(100);
      const planId = (await createPlan(orderId, 100)).body.productionPlanId as number;
      await confirmRaw(planId).then((response) => expect(response.status).toBe(200));
      expect(await orderOf(orderId)).toMatchObject({ confirmedPlanQty: 100, remainingQty: 0, autoPlan: { status: 'DONE', reasons: [] } });

      await prisma.work_order.updateMany({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'CANCELLED' } });

      expect(await orderOf(orderId)).toMatchObject({ confirmedPlanQty: 0, remainingQty: 100, planStatusCode: 'UNPLANNED', autoPlan: { status: 'NEEDS_REVIEW', reasons: ['QTY_REMAINING'] } });
      const done = await request(app.getHttpServer())
        .get('/api/planning/production-orders')
        .query({ q: `${PREFIX}-Q`, autoPlanStatus: 'DONE' })
        .set('Cookie', cookie)
        .expect(200);
      expect((done.body.items as { productionOrderId: number }[]).map((row) => row.productionOrderId)).not.toContain(orderId);
      expect((await createPlan(orderId, 100)).status).toBe(201);
    });

    it('W/O 가 일부만 취소된 확정 계획은 확정 계획량에 남고, 전부 취소돼야 빠진다', async () => {
      const orderId = await makeOrder(100);
      const planId = (await createPlan(orderId, 100)).body.productionPlanId as number;
      await confirmRaw(planId).then((response) => expect(response.status).toBe(200));
      const workOrders = await prisma.work_order.findMany({ where: { production_plan_id: BigInt(planId) }, orderBy: { work_order_id: 'asc' } });
      expect(workOrders.length).toBeGreaterThan(1);

      await prisma.work_order.update({ where: { work_order_id: workOrders[0].work_order_id }, data: { status_code: 'CANCELLED' } });
      expect(await orderOf(orderId)).toMatchObject({ confirmedPlanQty: 100, remainingQty: 0, planStatusCode: 'PLANNED', autoPlan: { status: 'DONE' } });

      await prisma.work_order.updateMany({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'CANCELLED' } });
      expect(await orderOf(orderId)).toMatchObject({ confirmedPlanQty: 0, remainingQty: 100, planStatusCode: 'UNPLANNED' });
    });

    it('W/O 를 모두 취소한 뒤 :auto-plan 은 아무것도 만들지 않고 사유를 QTY_REMAINING 으로 보인다 — 다시 실행 안내가 아니다', async () => {
      const orderId = await makeOrder(100);
      const planId = (await createPlan(orderId, 100)).body.productionPlanId as number;
      await confirmRaw(planId).then((response) => expect(response.status).toBe(200));
      await prisma.work_order.updateMany({ where: { production_plan_id: BigInt(planId) }, data: { status_code: 'CANCELLED' } });

      const response = await request(app.getHttpServer())
        .post(`/api/planning/production-orders/${orderId}:auto-plan`)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .expect(200);

      expect(response.body).toEqual({ productionOrderId: orderId, outcome: 'NOT_PLANNED', productionPlanId: null, reasons: ['QTY_REMAINING'] });
      expect(await orderOf(orderId)).toMatchObject({ autoPlan: { status: 'NEEDS_REVIEW', reasons: ['QTY_REMAINING'] } });
      expect(await prisma.production_plan.count({ where: { production_order_id: BigInt(orderId) } })).toBe(1);
    });

    it('취소된 ERP W/O 는 planStatusCode 를 싣지 않고 planStatusCode 조건에서 빠진다', async () => {
      const orderId = await makeOrder(100, { status_code: 'CANCELLED' });

      const detail = await orderOf(orderId);
      expect(detail).toMatchObject({ remainingQty: 100 });
      expect('planStatusCode' in detail).toBe(false);
      const response = await request(app.getHttpServer())
        .get('/api/planning/production-orders')
        .query({ q: `${PREFIX}-Q`, planStatusCode: 'UNPLANNED' })
        .set('Cookie', cookie)
        .expect(200);
      expect((response.body.items as { productionOrderId: number }[]).map((row) => row.productionOrderId)).not.toContain(orderId);
    });

    it('품목그룹 코드·이름을 싣고 품목그룹과 계획 시작일 기간으로 거른다', async () => {
      const inside = await makeOrder(10, { planned_start_date: new Date('2026-11-10T00:00:00.000Z') });
      const outside = await makeOrder(10, { planned_start_date: new Date('2026-12-10T00:00:00.000Z') });
      const base = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(inside) } });
      await prisma.item.update({ where: { item_id: base.item_id }, data: { erp_item_group_code: 'ZZ-Q', erp_item_group_name: '검사 품목그룹' } });

      expect(await orderOf(inside)).toMatchObject({ itemGroupCode: 'ZZ-Q', itemGroupName: '검사 품목그룹', plannedStartDate: '2026-11-10' });

      const idsOf = async (query: Record<string, string>) => {
        const response = await request(app.getHttpServer())
          .get('/api/planning/production-orders')
          .query({ q: `${PREFIX}-Q`, ...query })
          .set('Cookie', cookie)
          .expect(200);
        return (response.body.items as { productionOrderId: number }[]).map((row) => row.productionOrderId);
      };
      expect(await idsOf({ itemGroupCode: 'ZZ-Q', plannedStartDateFrom: '2026-11-01', plannedStartDateTo: '2026-11-30' })).toEqual([inside]);
      expect(await idsOf({ itemGroupCode: 'ZZ-Q', plannedStartDateFrom: '2026-12-01' })).toEqual([outside]);
      expect(await idsOf({ itemGroupCode: 'NOPE' })).toEqual([]);
      // 계획 시작일 오름차순이 기본 정렬이다.
      expect(await idsOf({ itemGroupCode: 'ZZ-Q', plannedStartDateFrom: '2026-11-01' })).toEqual([inside, outside]);
    });
  });

  /** `:confirm` 200 — 확정도 실제 오퍼레이션으로 한다(§8-1 관행). */
  /** 이 묶음만 공장에 작업 캘린더를 붙인다 — 앞 묶음은 캘린더·정책이 없어 판정 불가다. 날짜는 앞 묶음과 겹치지 않는 2027-05. */
  describe('계획일 출처 · 휴일 경고', () => {
    const HOLIDAY = '2027-05-04';
    const OPEN = '2027-05-05';
    let orderId = 0;
    const send = (method: 'post' | 'put', path: string, body: object, ifMatch?: string) => {
      const call = request(app.getHttpServer())[method](`/api/planning/production-plans${path}`).set('Cookie', cookie).set('Idempotency-Key', randomUUID());
      return (ifMatch === undefined ? call : call.set('If-Match', ifMatch)).send(body);
    };
    const put = async (planId: number, body: object) => (await send('put', `/${planId}`, body, await etagOf(planId)).expect(200)).body;
    // 같은 날·같은 교대의 계획 여럿 — 계획마다 라인을 새로 만든다(캘린더는 공장에 걸려 라인이 달라도 판정이 같다).
    let lines = 0;
    const create = async (extra: object) => {
      const line = await prisma.production_line.create({ data: { plant_id: plantId, line_code: `${PREFIX}-HL${String(lines += 1)}`, line_name: '계획조회검사휴일라인' } });
      return (await send('post', '', {
        productionOrderId: orderId, planDate: HOLIDAY, plannedQty: 1, uomId, bomId, routingId,
        plannedLineId: Number(line.production_line_id), plannedShiftId: shiftId, ...extra,
      }).expect(201)).body;
    };

    beforeAll(async () => {
      const base = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: BigInt(orderWId) } });
      orderId = Number((await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-PO-HOL`, business_unit_id: base.business_unit_id, plant_id: base.plant_id, item_id: base.item_id,
        order_qty: 1000, uom_id: base.uom_id, status_code: 'RECEIVED',
      } })).production_order_id);
      const calendar = await prisma.work_calendar.create({ data: { calendar_code: `${PREFIX}-CAL`, calendar_name: PREFIX } });
      await prisma.work_calendar_application.create({ data: {
        work_calendar_id: calendar.work_calendar_id, target_type_code: 'PLANT', target_id: plantId, effective_from: new Date('2027-01-01T00:00:00.000Z'),
      } });
      await prisma.work_calendar_day.create({ data: {
        work_calendar_id: calendar.work_calendar_id, calendar_date: new Date(`${HOLIDAY}T00:00:00.000Z`), day_type_code: 'HOLIDAY', reason_code: 'PUBLIC_HOLIDAY',
      } });
    });

    it('시스템 지정 날짜는 휴일이어도 저장하고 판정·재검토 표시를 낸다', async () => {
      const created = await create({ planDateSourceCode: 'SYSTEM' });
      expect(validator('POST /planning/production-plans', '201')(created)).toBe(true);
      expect(created).toMatchObject({
        planDateSourceCode: 'SYSTEM',
        planDateCalendar: { date: HOLIDAY, statusCode: 'HOLIDAY', sourceCode: 'PLANT_CALENDAR', reasonCode: 'PUBLIC_HOLIDAY' },
        planDateReviewRequired: true,
      });
    });

    it('출처를 생략하면 USER — 휴일이어도 재검토 표시 없이 경고(판정)만 낸다', async () => {
      const created = await create({});
      expect(created).toMatchObject({ planDateSourceCode: 'USER', planDateCalendar: { statusCode: 'HOLIDAY' }, planDateReviewRequired: false });
    });

    it('출처는 날짜를 바꿀 때만 바뀐다 — 날짜 외 수정·같은 날짜 재전송은 그대로, 날짜를 바꾸면 보낸 값(생략 USER)', async () => {
      const planId = (await create({ planDateSourceCode: 'SYSTEM' })).productionPlanId as number;
      expect(await put(planId, { plannedQty: 2 })).toMatchObject({ planDateSourceCode: 'SYSTEM' });
      expect(await put(planId, { planDate: HOLIDAY, planDateSourceCode: 'USER' })).toMatchObject({ planDateSourceCode: 'SYSTEM' });
      const moved = await put(planId, { planDate: OPEN });
      expect(moved).toMatchObject({ planDateSourceCode: 'USER', planDateCalendar: { date: OPEN, statusCode: 'UNDETERMINED', sourceCode: 'NOT_CONFIGURED' }, planDateReviewRequired: false });
      expect(validator('PUT /planning/production-plans/{productionPlanId}')(moved)).toBe(true);
      expect(await put(planId, { planDate: HOLIDAY, planDateSourceCode: 'SYSTEM' })).toMatchObject({ planDateSourceCode: 'SYSTEM', planDateReviewRequired: true });
    });

    it('조회·확정이 출처를 보존하고 판정을 싣는다 — 휴일 계획도 확정된다', async () => {
      const planId = (await create({ planDateSourceCode: 'SYSTEM' })).productionPlanId as number;
      const detail = await request(app.getHttpServer()).get(`/api/planning/production-plans/${planId}`).set('Cookie', cookie).expect(200);
      expect(detail.body).toMatchObject({ planDateSourceCode: 'SYSTEM', planDateReviewRequired: true });
      const list = await request(app.getHttpServer()).get('/api/planning/production-plans').query({ productionOrderId: orderId }).set('Cookie', cookie).expect(200);
      expect(validator('GET /planning/production-plans')(list.body)).toBe(true);
      expect(list.body.items.find((item: { productionPlanId: number }) => item.productionPlanId === planId)).toMatchObject({ planDateSourceCode: 'SYSTEM', planDateCalendar: { statusCode: 'HOLIDAY' } });

      const confirmed = (await confirmPlan(planId)).body;
      expect(confirmed).toMatchObject({ statusCode: 'CONFIRMED', planDateSourceCode: 'SYSTEM', planDateCalendar: { statusCode: 'HOLIDAY' }, planDateReviewRequired: false });
      expect(validator('POST /planning/production-plans/{productionPlanId}:confirm')(confirmed)).toBe(true);
    });
  });

  async function confirmPlan(productionPlanId: number): Promise<request.Response> {
    return request(app.getHttpServer())
      .post(`/api/planning/production-plans/${productionPlanId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', await etagOf(productionPlanId))
      .expect(200);
  }

  /** 전개분을 공정 순(`routing_operation_id` asc = seq 10·20·30)으로 돌려준다. */
  // ⛔ `routing_operation_id asc` 로 정렬하지 않는다 — 픽스처가 공정 3행을 동시에 INSERT 해
  // 시퀀스 배정 순서가 seq 순(10·20·30)과 어긋날 수 있고, 그러면 `operationIds` 와의 비교가
  // 무작위로 깨진다(리뷰 #278 Blocker). 업무 축인 `operation_seq` 로 센다.
  async function workOrdersOf(productionPlanId: number) {
    return prisma.work_order.findMany({
      where: { production_plan_id: BigInt(productionPlanId) },
      orderBy: { routing_operation: { operation_seq: 'asc' } },
    });
  }

  async function dependencyRowsOf(workOrders: { work_order_id: bigint }[]) {
    const ids = workOrders.map((row) => row.work_order_id);
    return prisma.work_order_dependency.findMany({
      where: { predecessor_work_order_id: { in: ids } },
      orderBy: { work_order_dependency_id: 'asc' },
    });
  }

  /** 다른 Routing 에 매달린 DRAFT 계획 — 공정 0건 갈래용. */
  async function createPlanOn(routing: number, planDate: string): Promise<number> {
    const response = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderWId, planDate, plannedQty: 5, uomId, bomId, routingId: routing })
      .expect(201);
    return response.body.productionPlanId as number;
  }

  /** POST 로 DRAFT 계획 하나를 만들고 id 를 돌려준다(§8-1 관행 — 픽스처를 오퍼레이션으로 세운다). */
  async function createPlan(planDate: string, plannedQty: number): Promise<number> {
    const response = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderWId, planDate, plannedQty, uomId, bomId, routingId })
      .expect(201);
    return response.body.productionPlanId as number;
  }

  /** 상세 GET 의 ETag(`version_no`)를 문자열로 돌려준다. */
  async function etagOf(productionPlanId: number): Promise<string> {
    const response = await request(app.getHttpServer())
      .get(`/api/planning/production-plans/${productionPlanId}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.headers.etag as string;
  }

  async function makeCatalog(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '계획조회검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '계획조회검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '계획조회검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    plantId = plant.plant_id;
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: { item_code: `${PREFIX}-IT`, item_name: '계획조회검사품목', name_vi: 'Hàng kế hoạch', item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id, lot_controlled: true },
    });
    const process = await prisma.process.create({
      data: { plant_id: plantId, process_code: `${PREFIX}-PR`, process_name: '사출공정', process_type_code: 'MOLDING' },
    });
    const routing = await prisma.routing.create({
      data: { item_id: item.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'CONFIRMED' },
    });
    routingId = Number(routing.routing_id);
    const operations = await Promise.all(
      [10, 20, 30].map((seq) =>
        prisma.routing_operation.create({
          data: { routing_id: routing.routing_id, operation_seq: seq, process_id: process.process_id, operation_name: `공정${seq}` },
        }),
      ),
    );
    operationIds = operations.map((operation) => Number(operation.routing_operation_id));
    const emptyRouting = await prisma.routing.create({
      data: { item_id: item.item_id, routing_code: `${PREFIX}-RT-EMPTY`, routing_version: 1, status_code: 'CONFIRMED' },
    });
    emptyRoutingId = Number(emptyRouting.routing_id);
    // 계획에 걸 수 없는 Routing 셋. 공정을 하나씩 달아 LINE_REQUIRED 와 섞이지 않게 한다.
    const otherItem = await prisma.item.create({
      data: { item_code: `${PREFIX}-IT-OTHER`, item_name: '계획조회검사다른품목', item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id, lot_controlled: true },
    });
    const unusable = [
      { key: 'draft', item_id: item.item_id, routing_version: 2, status_code: 'DRAFT' },
      { key: 'expired', item_id: item.item_id, routing_version: 3, status_code: 'CONFIRMED', effective_to: new Date('2026-01-01T00:00:00.000Z') },
      { key: 'otherItem', item_id: otherItem.item_id, routing_version: 1, status_code: 'CONFIRMED' },
      { key: 'laterObsolete', item_id: item.item_id, routing_version: 4, status_code: 'CONFIRMED' },
    ] as const;
    for (const { key, ...data } of unusable) {
      const row = await prisma.routing.create({ data: { ...data, routing_code: `${PREFIX}-RT-${key}` } });
      await prisma.routing_operation.create({
        data: { routing_id: row.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: '공정10' },
      });
      unusableRoutingIds[key] = Number(row.routing_id);
    }
    // `:confirm` 이 옮길 의존 2행(§3-4).
    await prisma.routing_operation_dependency.createMany({
      data: [
        { predecessor_operation_id: operations[0].routing_operation_id, successor_operation_id: operations[1].routing_operation_id },
        { predecessor_operation_id: operations[1].routing_operation_id, successor_operation_id: operations[2].routing_operation_id },
      ],
    });
    const bom = await prisma.bom.create({
      data: {
        parent_item_id: item.item_id,
        bom_code: `${PREFIX}-BOM`,
        bom_version: 1,
        status_code: 'ACTIVE',
        // 작성중 계획은 품목의 ERP 기본 BOM 만 쓴다.
        is_default: true,
        effective_from: new Date('2026-01-01T00:00:00.000Z'),
        base_qty: 1,
        base_uom_id: uom.uom_id,
      },
    });
    bomId = Number(bom.bom_id);
    const line = await prisma.production_line.create({
      data: { plant_id: plant.plant_id, line_code: `${PREFIX}-LN`, line_name: '계획조회검사라인' },
    });
    lineId = Number(line.production_line_id);
    const nine = { start_time: new Date('1970-01-01T09:00:00.000Z'), end_time: new Date('1970-01-01T21:00:00.000Z') };
    shiftId = Number((await prisma.shift.create({ data: { plant_id: plant.plant_id, shift_code: `${PREFIX}-S1`, shift_name: '기본', ...nine } })).shift_id);
    const otherPlant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-PX`, plant_name: '계획조회검사다른공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    foreignShiftId = Number((await prisma.shift.create({ data: { plant_id: otherPlant.plant_id, shift_code: `${PREFIX}-F1`, shift_name: '다른공장', ...nine } })).shift_id);
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '계획조회검사창고',
        warehouse_type_code: 'GENERAL',
        management_level_code: 'LOCATION',
      },
    });
    const location = await prisma.location.create({
      data: { warehouse_id: warehouse.warehouse_id, location_code: `${PREFIX}-LOC`, location_name: '계획조회검사위치', location_type_code: 'BIN' },
    });
    locationId = Number(location.location_id);

    const orderA = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO-A`,
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        item_id: item.item_id,
        order_qty: 500,
        uom_id: uom.uom_id,
        status_code: 'RECEIVED',
      },
    });
    orderAId = Number(orderA.production_order_id);
    const orderB = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO-B`,
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        item_id: item.item_id,
        order_qty: 300,
        uom_id: uom.uom_id,
        status_code: 'RECEIVED',
      },
    });
    orderBId = Number(orderB.production_order_id);
    // POST·PUT·DELETE 전용 — 목록·정렬 단언(orderA·orderB)과 계획 수가 섞이지 않는다.
    const orderW = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO-W`,
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        item_id: item.item_id,
        order_qty: 1000,
        uom_id: uom.uom_id,
        status_code: 'RECEIVED',
      },
    });
    orderWId = Number(orderW.production_order_id);
  }

  /** 목록·상세 테스트가 쓰는 계획 넷 — 전부 실제 `POST` 로 만든다(§8-1 관행). */
  async function makePlanFixtures(): Promise<void> {
    const planA = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderAId, planDate: '2026-09-01', plannedQty: 100, uomId, bomId, routingId })
      .expect(201);
    planAId = planA.body.productionPlanId as number;
    const planB = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderAId, planDate: '2026-09-10', plannedQty: 200, uomId, bomId, routingId })
      .expect(201);
    planBId = planB.body.productionPlanId as number;
    await confirmPlan(planBId);

    const planC = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderBId, planDate: '2026-09-05', plannedQty: 150, uomId, bomId, routingId })
      .expect(201);
    planCId = planC.body.productionPlanId as number;

    // 가장 늦게 만들지만(id 최대) 날짜는 가장 이르다 — `plan_date asc` 가 1순위임을 못 박는다.
    const planD = await request(app.getHttpServer())
      .post('/api/planning/production-plans')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ productionOrderId: orderAId, planDate: '2026-08-20', plannedQty: 50, uomId, bomId, routingId })
      .expect(201);
    planDId = planD.body.productionPlanId as number;
  }

  async function makeUser(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '계획조회검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '계획조회검사용' } });
    await prisma.role_permission.createMany({
      data: [
        { role_id: role.role_id, permission_code: 'W-02-01' },
        { role_id: role.role_id, permission_code: 'W-02-02' },
      ],
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
  }

  async function login(): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** §8-2 — 자가 치유 `deleteMany`(역순 · 분할 자식 먼저). `beforeAll`·`afterAll` 둘 다 부른다.
   *  ⚠ `plan_no` 는 이제 채번(`PP-{YYYYMMDD}-{SEQ4}`)이 지어 `PREFIX` 로 시작하지 않는다 —
   *  `production_order` 관계로 좁힌다. */
  async function cleanup(): Promise<void> {
    const calendars = { work_calendar: { calendar_code: { startsWith: PREFIX } } };
    await prisma.work_calendar_day.deleteMany({ where: calendars });
    await prisma.work_calendar_application.deleteMany({ where: calendars });
    await prisma.work_calendar.deleteMany({ where: { calendar_code: { startsWith: PREFIX } } });
    const scope = { production_order: { production_order_no: { startsWith: PREFIX } } };
    // 전개분 — `work_order_dependency` → `work_order` 가 계획보다 먼저다(§8-2 역순).
    const plans = await prisma.production_plan.findMany({ where: scope, select: { production_plan_id: true } });
    const planIds = plans.map((row) => row.production_plan_id);
    const workOrders = await prisma.work_order.findMany({
      // 계획 삭제가 계획 연결을 비운 취소 W/O 도 지운다.
      where: { OR: [{ production_plan_id: { in: planIds } }, { production_plan_id: null, item: { item_code: { startsWith: PREFIX } } }] },
      select: { work_order_id: true },
    });
    const workOrderIds = workOrders.map((row) => row.work_order_id);
    await prisma.work_order_dependency.deleteMany({
      where: {
        OR: [
          { predecessor_work_order_id: { in: workOrderIds } },
          { successor_work_order_id: { in: workOrderIds } },
        ],
      },
    });
    await prisma.work_order.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.item_resource_map.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.item_production_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.mold.deleteMany({ where: { mold_code: { startsWith: PREFIX } } });
    await prisma.production_plan.deleteMany({ where: { ...scope, split_of_plan_id: { not: null } } });
    await prisma.production_plan.deleteMany({ where: scope });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    const operations = await prisma.routing_operation.findMany({
      where: { routing: { routing_code: { startsWith: PREFIX } } },
      select: { routing_operation_id: true },
    });
    const routingOperationIds = operations.map((row) => row.routing_operation_id);
    await prisma.routing_operation_dependency.deleteMany({
      where: {
        OR: [
          { predecessor_operation_id: { in: routingOperationIds } },
          { successor_operation_id: { in: routingOperationIds } },
        ],
      },
    });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: { location_code: { startsWith: PREFIX } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.shift.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });

    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
