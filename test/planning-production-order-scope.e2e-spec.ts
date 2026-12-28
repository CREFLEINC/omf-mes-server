/**
 * ERP W/O 목록·건수·단건·`:auto-plan` 에 사용자 데이터 범위(공장)를 건다 (e2e).
 *
 * 범위 규칙은 대시보드 `scopedPlantWhere` 와 같다 — 줄마다 공장 > 사업부 > 법인, 줄이 없으면 제한 없음.
 * 범위 밖 `plantId` 는 403, 범위 밖 단건은 존재를 드러내지 않게 404 다.
 */
import { randomUUID } from 'node:crypto';

import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'POS222';
const BASE = '/api/planning/production-orders';

describe('ERP W/O 사용자 데이터 범위 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  let userId: bigint;
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await fixtures();
  }, 120_000);

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await app.close();
    }
  });

  afterEach(() => setScopes([]));

  const setScopes = async (scopes: { business_unit_id?: bigint; plant_id?: bigint; legal_entity_id?: bigint }[]) => {
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: userId } });
    if (scopes.length > 0) await prisma.user_data_scope.createMany({ data: scopes.map((scope) => ({ app_user_id: userId, ...scope })) });
  };
  const list = (query: Record<string, unknown> = {}) =>
    request(app.getHttpServer()).get(BASE).query({ q: PREFIX, size: 100, ...query }).set('Cookie', cookie);
  const noOf = async (query: Record<string, unknown> = {}) =>
    ((await list(query).expect(200)).body as { items: { productionOrderNo: string }[] }).items
      .map((row) => row.productionOrderNo.replace(`${PREFIX}-`, ''));
  const totalOf = async (query: Record<string, unknown> = {}) =>
    ((await list(query).expect(200)).body as { page: { total: number } }).page.total;
  const detail = (key: string) => request(app.getHttpServer()).get(`${BASE}/${ids[key]}`).set('Cookie', cookie);
  const acknowledge = (key: string) => request(app.getHttpServer()).post(`${BASE}/${ids[key]}:acknowledge`)
    .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1').send({ decisionCode: 'APPLY' });
  const resync = (key: string) => request(app.getHttpServer()).post(`${BASE}/${ids[key]}:resync`)
    .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send({});
  const autoPlan = (key: string) => request(app.getHttpServer()).post(`${BASE}/${ids[key]}:auto-plan`)
    .set('Cookie', cookie).set('Idempotency-Key', randomUUID());

  it('공장 범위 — 목록은 그 공장 오더만(기본 Prisma 경로 total 포함), 범위 밖 plantId 는 403', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);

    expect(await noOf()).toEqual(['P1', 'A1', 'C1']);
    expect(await totalOf()).toBe(3);
    expect(await noOf({ plantId: Number(ids.plant1) })).toEqual(['P1', 'A1', 'C1']);
    const denied = await list({ plantId: Number(ids.plant3) }).expect(403);
    expect(denied.body).toEqual({
      errors: [{ scope: 'field', field: 'plantId', code: 'PERMISSION_DENIED', message: '이 공장에 대한 데이터 권한이 없습니다.' }],
    });
    await list({ plantId: Number(ids.plant2) }).expect(403);
  });

  it('공장 범위 — 칩 건수(size=1 의 total)와 자동 계획 상태 필터도 범위 안만 센다', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);

    expect(await totalOf({ worklistState: 'CANCELLED', size: 1 })).toBe(1);
    expect(await noOf({ worklistState: 'CANCELLED' })).toEqual(['P1']);
    expect(await totalOf({ worklistState: 'BEFORE_PLAN', size: 1 })).toBe(2);
    expect(await noOf({ autoPlanStatus: 'NEEDS_REVIEW' })).toEqual(['A1', 'C1']);
    await list({ worklistState: 'CANCELLED', plantId: Number(ids.plant3) }).expect(403);
    await list({ autoPlanStatus: 'NEEDS_REVIEW', plantId: Number(ids.plant3) }).expect(403);

    await setScopes([]);
    expect(await totalOf({ worklistState: 'CANCELLED', size: 1 })).toBe(4);
    expect(await noOf({ autoPlanStatus: 'NEEDS_REVIEW' })).toEqual(['A1', 'A3', 'C1', 'C3', 'CX']);
  });

  it('공장 범위 — 확인 안 한 것만 보기(unacknowledgedOnly)도 범위 안만', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);
    // A1 은 확인됨이라 빠지고, 범위 밖 A3 은 확인 안 했어도 안 보인다.
    expect(await noOf({ unacknowledgedOnly: true })).toEqual(['P1', 'C1']);
    expect(await noOf({ unacknowledgedOnly: true, worklistState: 'BEFORE_PLAN' })).toEqual(['C1']);

    await setScopes([]);
    expect(await noOf({ unacknowledgedOnly: true })).toEqual(['P1', 'P2', 'P3', 'P4', 'A3', 'C1', 'C3', 'CX']);
  });

  it('공장 범위 — 하위 포함 조회는 루트도 하위도 범위 안만(Prisma 경로와 SQL 경로 모두)', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);

    // CX 는 A1 의 하위지만 다른 공장이라 보이지 않는다.
    expect(await noOf({ includeChildren: true })).toEqual(['P1', 'A1', 'C1']);
    expect(await totalOf({ includeChildren: true })).toBe(2);
    expect(await noOf({ includeChildren: true, worklistState: 'BEFORE_PLAN' })).toEqual(['A1', 'C1']);
    expect(await noOf({ includeChildren: true, autoPlanStatus: 'NEEDS_REVIEW' })).toEqual(['A1', 'C1']);

    await setScopes([{ plant_id: ids.plant3 }]);
    expect(await noOf({ includeChildren: true })).toEqual(['P3', 'A3', 'C3']);
    expect(await noOf({ includeChildren: true, worklistState: 'BEFORE_PLAN' })).toEqual(['A3', 'C3']);

    await setScopes([]);
    expect(await noOf({ includeChildren: true, worklistState: 'BEFORE_PLAN' })).toEqual(['A1', 'A3', 'C1', 'C3', 'CX']);
  });

  it('공장 범위 — 단건·자동 계획·확인·재동기는 범위 밖이면 404', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);

    await detail('P1').expect(200);
    await detail('P3').expect(404);
    // 취소된 오더라 범위 안이면 계획 전에 400 STATE_LOCKED 로 멈춘다 — 범위 밖은 그 앞에서 404 다.
    const locked = await autoPlan('P1').expect(400);
    expect(JSON.stringify(locked.body)).toContain('STATE_LOCKED');
    await autoPlan('P3').expect(404);

    await acknowledge('P3').expect(404);
    await resync('P3').expect(404);
    await resync('P1').expect(202);
    expect(await prisma.integration_message.count({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: ids.P3 } })).toBe(0);
    // 범위 안이면 범위를 지나 확인 처리에 닿는다 — 받은 변경이 없는 오더라 400 STATE_LOCKED 로 멈춘다.
    const unchanged = await acknowledge('P1').expect(400);
    expect(JSON.stringify(unchanged.body)).toContain('STATE_LOCKED');
  });

  it('사업부 범위 — 그 사업부의 공장 전부', async () => {
    await setScopes([{ business_unit_id: ids.unit1 }]);

    expect(await noOf()).toEqual(['P1', 'P2', 'A1', 'C1']);
    await list({ plantId: Number(ids.plant2) }).expect(200);
    await list({ plantId: Number(ids.plant3) }).expect(403);
    await detail('P2').expect(200);
    await detail('P3').expect(404);
  });

  it('법인 범위 — 그 법인의 공장 전부, 다른 법인은 403·404', async () => {
    await setScopes([{ legal_entity_id: ids.entity1 }]);

    expect(await noOf()).toEqual(['P1', 'P2', 'P3', 'A1', 'A3', 'C1', 'C3', 'CX']);
    await list({ plantId: Number(ids.plant3) }).expect(200);
    await list({ plantId: Number(ids.plant4) }).expect(403);
    await detail('P3').expect(200);
    await detail('P4').expect(404);
  });

  it('여러 줄은 합친다 — 공장 + 다른 사업부의 공장', async () => {
    await setScopes([{ plant_id: ids.plant1 }, { business_unit_id: ids.unit2 }]);

    expect(await noOf()).toEqual(['P1', 'P3', 'A1', 'A3', 'C1', 'C3', 'CX']);
    await list({ plantId: Number(ids.plant2) }).expect(403);
  });

  it('범위는 있는데 공장이 하나도 안 남으면 빈 목록 200 이고 어느 plantId 도 403', async () => {
    // 이 법인 아래 공장이 없다.
    await setScopes([{ legal_entity_id: ids.emptyEntity }]);

    expect(await noOf()).toEqual([]);
    await list({ plantId: Number(ids.plant1) }).expect(403);
    await detail('P1').expect(404);
  });

  it('범위가 없으면 지금처럼 전체 공장', async () => {
    await setScopes([]);

    expect(await noOf()).toEqual(['P1', 'P2', 'P3', 'P4', 'A1', 'A3', 'C1', 'C3', 'CX']);
    await list({ plantId: Number(ids.plant4) }).expect(200);
    await detail('P4').expect(200);
    expect(JSON.stringify((await autoPlan('P4').expect(400)).body)).toContain('STATE_LOCKED');
  });

  it('생산 오더는 담당 공장 선택을 검증하며 ERP 연결은 재요청에도 같은 오더를 남긴다', async () => {
    const createKey = randomUUID();
    const create = (fields = {}) => request(app.getHttpServer()).post(`${BASE}/internal`)
      .set('Cookie', cookie).set('Idempotency-Key', createKey)
      .send({ itemId: Number(ids.item), orderQty: 5, ...fields });
    await create().expect(403);
    await setScopes([{ plant_id: ids.plant1 }, { plant_id: ids.plant2 }]);
    await create().expect(403);
    await create({ plantId: Number(ids.plant3) }).expect(403);
    const input = { plantId: Number(ids.plant1), plannedStartDate: '2026-12-10' };
    const candidates = await request(app.getHttpServer()).get('/api/mdm/items')
      .query({ productionPlantId: Number(ids.plant1), q: PREFIX }).set('Cookie', cookie).expect(200);
    expect(candidates.body.items.map((item: { itemId: number }) => item.itemId)).toEqual([Number(ids.item)]);
    await request(app.getHttpServer()).post(`${BASE}/internal`).set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ plantId: Number(ids.plant1), itemId: Number(ids.material), orderQty: 5 }).expect(400);
    const created = (await create(input).expect(201)).body;
    expect(created).toMatchObject({ isMesInternal: true, plantId: Number(ids.plant1), orderQty: 5, plannedStartDate: input.plannedStartDate });
    expect(created.productionOrderNo).toMatch(/^MES-/);
    expect((await create(input).expect(201)).body.productionOrderId).toBe(created.productionOrderId);

    const erpOrderNo = `${PREFIX}-ERP-LINK`;
    await prisma.production_order.create({ data: {
      production_order_no: erpOrderNo, erp_order_no: erpOrderNo, erp_operation_no: '010',
      plant_id: ids.plant1, business_unit_id: ids.unit1, item_id: ids.item, uom_id: ids.uom,
      order_qty: 7, status_code: 'RECEIVED', planned_start_date: new Date('2026-12-12'),
    } });
    const review = () => request(app.getHttpServer()).get(`${BASE}/${created.productionOrderId}/erp-link`).set('Cookie', cookie);
    await review().expect(200);
    await setScopes([{ plant_id: ids.plant3 }]);
    await review().expect(404);
    await list({ linkTargetFor: created.productionOrderId }).expect(404);
    await setScopes([]);
    await review().expect(200, { erpOrderNo: null, receipts: [] });
    const selectable = await list({ q: PREFIX, linkTargetFor: created.productionOrderId, size: 1 }).expect(200);
    expect(selectable.body.page.total).toBe(1);
    expect(selectable.body.items).toEqual([expect.objectContaining({ productionOrderNo: erpOrderNo })]);
    const link = (number: string, values = {}) => request(app.getHttpServer()).post(`${BASE}/${created.productionOrderId}/erp-link`)
      .set('Cookie', cookie).send({ erpOrderNo: number, ...values });
    await link(`${PREFIX}-MISSING`).expect(400);
    await link(erpOrderNo, { erpVersion: 99 }).expect(409);
    expect((await link(erpOrderNo, { mesVersion: 1, erpVersion: 1, plannedQty: 0 }).expect(200)).body).toEqual({ erpOrderNo, receipts: [] });
    await link(erpOrderNo).expect(200);
    const detail = await request(app.getHttpServer()).get(`${BASE}/${created.productionOrderId}`).set('Cookie', cookie).expect(200);
    expect(detail.body).toMatchObject({ erpOrderNo, productionOrderNo: created.productionOrderNo, orderQty: 7, plannedStartDate: '2026-12-12' });
    for (const filters of [{}, { worklistState: 'BEFORE_PLAN' }]) {
      const found = await list({ q: erpOrderNo, ...filters }).expect(200);
      expect(found.body.items).toEqual([expect.objectContaining({ productionOrderNo: created.productionOrderNo, erpOrderNo })]);
    }
    expect((await list({ linkTargetFor: created.productionOrderId }).expect(200)).body.page.total).toBe(0);
    await setScopes([{ plant_id: ids.plant3 }]);
    await link(erpOrderNo).expect(404);
  });

  it('공장 범위 — 만드는 순서 바꾸기는 범위 밖 계획이 섞이면 없는 계획으로 막는다', async () => {
    const bom = await prisma.bom.findFirstOrThrow({ where: { parent_item_id: ids.item } });
    const routing = await prisma.routing.findFirstOrThrow({ where: { item_id: ids.item } });
    const planOf = (key: string) => prisma.production_plan.create({ data: {
      production_order_id: ids[key], plan_no: `${PREFIX}-REORDER-${key}`, plan_date: new Date('2026-12-19'), status_code: 'DRAFT', planned_qty: 1, uom_id: ids.uom,
      bom_id: bom.bom_id, routing_id: routing.routing_id,
    } });
    const [inside, outside] = [await planOf('A1'), await planOf('A3')].map((plan) => Number(plan.production_plan_id));
    const reorder = (productionPlanIds: number[]) => request(app.getHttpServer()).post('/api/planning/production-plans:reorder').set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).send({ plannedLineId: 1, planDate: '2026-12-19', plannedShiftId: 1, productionPlanIds });
    await setScopes([{ plant_id: ids.plant1 }]);

    expect((await reorder([inside, outside]).expect(400)).body.errors).toEqual([expect.objectContaining({ field: 'productionPlanIds', code: 'INVALID' })]);
    // 범위 안 계획만이면 범위를 지나, 라인이 없는 계획이라 그 자리의 계획이 아니라는 409 에 닿는다.
    await reorder([inside]).expect(409);
    // 남기면 뒤 시험의 오더 A1 계획 수량을 차지한다.
    await prisma.production_plan.deleteMany({ where: { production_plan_id: { in: [BigInt(inside), BigInt(outside)] } } });
  });

  it('작업 시작 전 확정 계획 전체를 되돌리고 재요청을 재생하며 취소 사유를 남긴다', async () => {
    await setScopes([{ plant_id: ids.plant1 }]);
    const bom = await prisma.bom.findFirstOrThrow({ where: { parent_item_id: ids.item } });
    const operation = await prisma.routing_operation.findFirstOrThrow({ where: { routing: { item_id: ids.item } } });
    const plan = await prisma.production_plan.create({ data: {
      production_order_id: ids.A1, plan_no: `${PREFIX}-UNCONFIRM`, plan_date: new Date('2026-12-18'),
      status_code: 'CONFIRMED', confirmed_at: new Date(), confirmed_by: userId,
      planned_qty: 10, uom_id: ids.uom, bom_id: bom.bom_id, routing_id: operation.routing_id,
    } });
    const workOrder = await prisma.work_order.create({ data: {
      production_plan_id: plan.production_plan_id, routing_operation_id: operation.routing_operation_id,
      work_order_no: `${PREFIX}-UNCONFIRM-WO`, item_id: ids.item, order_qty: 10, uom_id: ids.uom,
      status_code: 'PLANNED', work_order_type_code: 'NORMAL',
    } });
    const key = randomUUID();
    const cancel = (reason: string, requestKey = key) => request(app.getHttpServer())
      .post(`${BASE}/${ids.A1}:unconfirm-plans`).set('Cookie', cookie)
      .set('Idempotency-Key', requestKey).send({ reason });
    await cancel('   ', randomUUID()).expect(400);

    // 배포까지는 투입 전이면 되돌린다(사용자 결정 2026-12-16) — 작업을 시작한 W/O 가 있으면 막는다.
    await prisma.work_order.update({ where: { work_order_id: workOrder.work_order_id }, data: { status_code: 'IN_PROGRESS', released_at: new Date() } });
    await cancel('일정 조정', randomUUID()).expect(400);
    expect((await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: plan.production_plan_id } })).status_code).toBe('CONFIRMED');
    await prisma.work_order.update({ where: { work_order_id: workOrder.work_order_id }, data: { status_code: 'PLANNED', released_at: null } });

    expect((await cancel(' 일정 조정 ').expect(200)).body).toEqual({ planCount: 1, workOrderCount: 1 });
    await cancel(' 일정 조정 ').expect(200);
    expect((await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: plan.production_plan_id } }))).toMatchObject({ status_code: 'DRAFT', confirmed_at: null });
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrder.work_order_id } })).status_code).toBe('CANCELLED');
    await prisma.bom.update({ where: { bom_id: bom.bom_id }, data: { is_default: true } });
    await request(app.getHttpServer()).post(`/api/planning/production-plans/${plan.production_plan_id}:confirm`)
      .set('Cookie', cookie).set('If-Match', String(plan.version_no + 1))
      .set('Idempotency-Key', randomUUID()).expect(200);
    const regenerated = await prisma.work_order.findMany({
      where: { production_plan_id: plan.production_plan_id }, orderBy: { work_order_id: 'asc' },
    });
    expect(regenerated.map((work) => work.status_code)).toEqual(['CANCELLED', 'PLANNED']);
    const audit = await request(app.getHttpServer()).get(`${BASE}/${ids.A1}/audit-events`).set('Cookie', cookie).expect(200);
    expect(audit.body.items).toEqual([expect.objectContaining({ reason: '일정 조정', afterValue: expect.objectContaining({ eventCode: 'PLAN_UNCONFIRMED' }) })]);
  });

  async function fixtures(): Promise<void> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-USER`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    userId = user.app_user_id;
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-ROLE`, role_name: PREFIX } });
    // 조회·자동 계획 W-02-01 · 확인 W-02-06 · 재동기 W-06-10.
    await prisma.role_permission.createMany({
      data: ['W-02-01', 'W-02-02', 'W-02-06', 'W-06-10'].map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;

    const legal = (code: string) => prisma.legal_entity.create({ data: {
      legal_entity_code: `${PREFIX}-${code}`, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    const entity1 = await legal('LE1');
    const entity2 = await legal('LE2');
    ids.entity1 = entity1.legal_entity_id;
    ids.emptyEntity = (await legal('LE3')).legal_entity_id;
    const unit = (code: string, legalEntityId: bigint) => prisma.business_unit.create({ data: {
      legal_entity_id: legalEntityId, business_unit_code: `${PREFIX}-${code}`, business_unit_name: PREFIX,
    } });
    ids.unit1 = (await unit('BU1', ids.entity1)).business_unit_id;
    ids.unit2 = (await unit('BU2', ids.entity1)).business_unit_id;
    const unit3 = (await unit('BU3', entity2.legal_entity_id)).business_unit_id;
    const plant = (code: string, legalEntityId: bigint, businessUnitId: bigint) => prisma.plant.create({ data: {
      legal_entity_id: legalEntityId, business_unit_id: businessUnitId, plant_code: `${PREFIX}-${code}`, plant_name: PREFIX,
      timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    ids.plant1 = (await plant('P1', ids.entity1, ids.unit1)).plant_id;
    ids.plant2 = (await plant('P2', ids.entity1, ids.unit1)).plant_id;
    ids.plant3 = (await plant('P3', ids.entity1, ids.unit2)).plant_id;
    ids.plant4 = (await plant('P4', entity2.legal_entity_id, unit3)).plant_id;
    const unitOf: Record<string, bigint> = {
      [String(ids.plant1)]: ids.unit1, [String(ids.plant2)]: ids.unit1, [String(ids.plant3)]: ids.unit2, [String(ids.plant4)]: unit3,
    };
    const uom = await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } });
    const item = await prisma.item.create({ data: { item_code: `${PREFIX}-IT`, item_name: PREFIX, item_type_code: 'FINISHED', base_uom_id: uom.uom_id } });

    ids.item = item.item_id;
    ids.uom = uom.uom_id;
    const material = await prisma.item.create({ data: {
      item_code: `${PREFIX}-RAW`, item_name: PREFIX, item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id,
    } });
    ids.material = material.item_id;
    const process = await prisma.process.create({ data: { plant_id: ids.plant1,
      process_code: `${PREFIX}-PR`, process_name: PREFIX, process_type_code: 'PRODUCTION',
    } });
    for (const product of [item, material]) {
      await prisma.bom.create({ data: {
        parent_item_id: product.item_id, bom_code: PREFIX, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2020-01-01'), base_qty: 1, base_uom_id: uom.uom_id, plant_id: ids.plant1,
      } });
      await prisma.routing.create({ data: {
        item_id: product.item_id, routing_code: PREFIX, routing_version: 1, status_code: 'CONFIRMED',
        routing_operation: { create: { process_id: process.process_id, operation_seq: 10, operation_name: PREFIX } },
      } });
    }

    // 만든 순서가 목록 순서다(계획 시작일·납기가 없으면 id 순). 취소 오더는 칩 CANCELLED, 그 밖은 시도했으나 계획이 없어 BEFORE_PLAN·NEEDS_REVIEW.
    const order = async (key: string, plantId: bigint, opts: { cancelled?: boolean; parent?: string } = {}) => {
      const row = await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-${key}`, business_unit_id: unitOf[String(plantId)], plant_id: plantId, item_id: item.item_id,
        order_qty: 10, uom_id: uom.uom_id, status_code: opts.cancelled === true ? 'CANCELLED' : 'CONFIRMED',
        auto_plan_attempted_at: opts.cancelled === true ? null : new Date(),
        parent_production_order_id: opts.parent === undefined ? null : ids[opts.parent],
        bom_level: opts.parent === undefined ? 0 : 1,
      } });
      ids[key] = row.production_order_id;
    };
    await order('P1', ids.plant1, { cancelled: true });
    await order('P2', ids.plant2, { cancelled: true });
    await order('P3', ids.plant3, { cancelled: true });
    await order('P4', ids.plant4, { cancelled: true });
    await order('A1', ids.plant1);
    await order('A3', ids.plant3);
    await order('C1', ids.plant1, { parent: 'A1' });
    await order('C3', ids.plant3, { parent: 'A3' });
    // A1 의 하위인데 다른 공장 — 루트의 범위를 따라가지 않고 자기 공장으로 거른다.
    await order('CX', ids.plant3, { parent: 'A1' });
    await prisma.production_order_acknowledgement.create({ data: {
      production_order_id: ids.A1, acknowledgement_type_code: 'PO_CHANGE', received_at: new Date(), acknowledged_at: new Date(),
      status_code: 'ACKNOWLEDGED', acknowledged_by: userId, acknowledge_decision_code: 'APPLY',
    } });
  }

  async function cleanup(): Promise<void> {
    if (!prisma) return;
    const users = await prisma.app_user.findMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
    const userIds = users.map((row) => row.app_user_id);
    // 범위 줄이 공장·법인을 가리키므로 가장 먼저 지운다.
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
    const orders = { production_order: { production_order_no: { startsWith: PREFIX } } };
    await prisma.production_order_acknowledgement.deleteMany({ where: orders });
    const orderIds = (await prisma.production_order.findMany({ where: { production_order_no: { startsWith: PREFIX } }, select: { production_order_id: true } }))
      .map((row) => row.production_order_id);
    await prisma.integration_message.deleteMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: { in: orderIds } } });
    await prisma.audit_event.deleteMany({ where: { target_type_code: 'PRODUCTION_ORDER', target_id: { in: orderIds } } });
    await prisma.work_order.deleteMany({ where: { production_plan: orders } });
    await prisma.production_plan.deleteMany({ where: orders });
    await prisma.production_order.updateMany({ where: { production_order_no: { startsWith: PREFIX } }, data: { parent_production_order_id: null, linked_internal_order_id: null } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.production_order.deleteMany({ where: { is_mes_internal: true, created_by: { in: userIds } } });
    const catalog = { item_code: { startsWith: PREFIX } };
    await prisma.routing_operation.deleteMany({ where: { routing: { item: catalog } } });
    await prisma.routing.deleteMany({ where: { item: catalog } });
    await prisma.bom.deleteMany({ where: { item: catalog } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: `${PREFIX}-ROLE` } } });
    await prisma.role.deleteMany({ where: { role_code: `${PREFIX}-ROLE` } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
  }
});
