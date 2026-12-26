/**
 * 재작업 W/O 발행 (e2e) — `POST /quality/nonconformances/{id}:issue-rework-work-order`
 * (omf-all-around#47 · 장부 P-33).
 *
 * ⭐ **이 경로가 서야 P-04-03(POP 재작업 실적 등록)이 대상을 찾는다.** 그전에는 재작업 유형 W/O
 *    를 만들 길이 없어 그 화면이 빈 목록이었다.
 *
 * ⭐ **상한은 처분 판정이 정한다** — 재작업 판정 수량 합에서 이미 발행한 W/O 수량을 뺀 잔량이다.
 *    ⛔ 같은 흐름의 일반 생산 실적은 초과를 막지 않고 되묻지만(omf-mes-client#1040), 재작업은
 *    **막는 쪽**이다(사용자 결정 2026-09-21).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'AA47RW';
const LOGIN_ID = 'e2e-aa47-probe';
const PASSWORD = 'PR-재작업발행-비밀번호';
/** ⭐ 발행 주체는 품질 담당이다 — `W-03-10` «만» 가진 계정으로 잰다(권한 매핑이 빠지면 403). */
const PERMISSION = 'W-03-10';
const ROLE = 'E2E_AA47_REWORK';

describe('재작업 W/O 발행 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];

  const ids: Record<string, bigint> = {};
  /** 부적합 이름 → id. 갈래마다 «자기» 부적합을 쓴다(순서 의존 0). */
  const ncIds: Record<string, number> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    await makeUser();
    await makeMasters();
    await makeNonconformances();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const issue = (nonconformanceId: number, ifMatch: string | number) =>
    request(app.getHttpServer())
      .post(`/api/quality/nonconformances/${nonconformanceId}:issue-rework-work-order`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', String(ifMatch));

  const body = (overrides: Record<string, unknown> = {}) => ({
    routingOperationId: Number(ids.operation),
    orderQty: 40,
    ...overrides,
  });

  it('⭐ 201 — REWORK 유형 W/O 가 서고 근거 부적합이 실린다', async () => {
    const response = await issue(ncIds.rework, 1).send(body()).expect(201);

    expect(response.body).toMatchObject({
      workOrderTypeCode: 'REWORK',
      statusCode: 'PLANNED',
      orderQty: 40,
      reworkSourceNonconformanceId: ncIds.rework,
      /* 60 − 40 = 20 — 화면이 중복 발행을 막는 값이다. */
      remainingQty: 20,
    });
    /* ⭐ 판정 저장과 같은 규율 — 발행이 부적합의 판을 올린다. */
    expect(response.headers.etag).toBe('2');

    const row = await prisma.work_order.findUniqueOrThrow({
      where: { work_order_id: BigInt(response.body.workOrderId) },
    });
    expect(row).toMatchObject({
      work_order_type_code: 'REWORK',
      rework_source_nonconformance_id: BigInt(ncIds.rework),
      rework_source_lot_id: ids.lotRework,
      production_plan_id: ids.plan,
    });

    /* ⭐ P-04-03 이 이 축으로 대상을 찾는다 — 그 조회가 실제로 잡는지까지 본다. */
    const listed = await request(app.getHttpServer())
      .get(`/api/production/work-orders?workOrderTypeCode=REWORK&size=50`)
      .set('Cookie', cookie)
      .expect(200);
    expect(
      (listed.body.items as { workOrderId: number }[]).some(
        (item) => item.workOrderId === response.body.workOrderId,
      ),
    ).toBe(true);
  });

  /* ⛔ 공정은 그 부적합 품목의 사용 중인 Routing 공정이어야 한다 — 다른 품목·초안·폐기·기간 전·기간 지난 Routing 공정은 400. */
  it('⛔ 부적합 품목의 사용 중인 Routing 공정이 아니면 400 이고 W/O 가 서지 않는다', async () => {
    const before = await prisma.work_order.count({ where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) } });

    for (const operationId of [ids.otherItemOperation, ids.draftOperation, ids.obsoleteOperation, ids.futureOperation, ids.expiredOperation]) {
      const response = await issue(ncIds.exceed, 1).send(body({ routingOperationId: Number(operationId), orderQty: 1 })).expect(400);
      expect(response.body.errors[0]).toMatchObject({ field: 'routingOperationId', code: 'INVALID' });
      expect(response.body.errors[0].message).toContain(`(${PREFIX}-IT)`);
      expect(response.body.errors[0].message).toContain('기준정보 관리 › 공정(Routing)');
    }
    expect(await prisma.work_order.count({ where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) } })).toBe(before);
  });

  it('⛔ MES 관리를 끈 공정이면 400 이고 W/O 가 서지 않는다(사용자 2026-12-16)', async () => {
    const before = await prisma.work_order.count({ where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) } });
    await prisma.routing_operation.update({ where: { routing_operation_id: ids.operation }, data: { mes_managed: false } });
    try {
      const response = await issue(ncIds.exceed, 1).send(body({ orderQty: 1 })).expect(400);
      expect(response.body.errors[0]).toMatchObject({ field: 'routingOperationId', code: 'INVALID' });
      expect(response.body.errors[0].message).toContain('MES 관리 공정이 아닙니다');
    } finally {
      await prisma.routing_operation.update({ where: { routing_operation_id: ids.operation }, data: { mes_managed: true } });
    }
    expect(await prisma.work_order.count({ where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) } })).toBe(before);
  });

  /* ⛔ 판정 잔량을 넘는 발행은 막는다 — 되돌릴 지시가 또 필요해진다. */
  it('⛔ 판정 잔량을 넘으면 409 이고 W/O 가 서지 않는다', async () => {
    const before = await prisma.work_order.count({
      where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) },
    });

    const response = await issue(ncIds.exceed, 1).send(body({ orderQty: 31 })).expect(409);

    expect(response.body).toMatchObject({ code: 'DISPOSITION_QTY_EXCEEDED' });
    expect(
      await prisma.work_order.count({ where: { rework_source_nonconformance_id: BigInt(ncIds.exceed) } }),
    ).toBe(before);
  });

  /* ⛔ 재작업 판정이 없으면 발행할 근거가 없다 — 폐기 판정만 있는 부적합이다. */
  it('⛔ 재작업 판정이 없으면 409 다', async () => {
    const response = await issue(ncIds.scrapOnly, 1).send(body({ orderQty: 1 })).expect(409);

    expect(response.body).toMatchObject({ code: 'INVALID_STATE' });
  });

  /* 원천 W/O 가 없는 부적합(입고 검사 등)은 승계할 계획이 없다 — 지어내지 않는다. */
  it('⛔ 원천 작업지시가 없는 부적합은 400 이다', async () => {
    const response = await issue(ncIds.noWorkOrder, 1).send(body({ orderQty: 1 })).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'nonconformanceId' });
  });

  /* ⛔ 낡은 토큰은 막는다 — 그사이 다른 사람이 잔량을 썼을 수 있다. */
  it('⛔ If-Match 가 낡으면 409 VERSION_CONFLICT 다', async () => {
    const response = await issue(ncIds.stale, 99).send(body({ orderQty: 1 })).expect(409);

    expect(response.body).toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  /* ⭐ 그 품목의 Routing 이면 기본이 아니어도 된다 — 수리 공정은 그 품목의 별도 Routing 으로 둔다. */
  it('⭐ 그 품목의 기본이 아닌 확정 Routing(수리용) 공정으로도 발행된다', async () => {
    const nc = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: BigInt(ncIds.rework) } });

    const response = await issue(ncIds.rework, nc.version_no).send(body({ routingOperationId: Number(ids.repairOperation), orderQty: 1 })).expect(201);

    expect(response.body).toMatchObject({ routingOperationId: Number(ids.repairOperation) });
  });

  describe('발행 전 조회 — GET …/rework-work-orders (사용자 승인 2026-12-26)', () => {
    const summary = (nonconformanceId: number) =>
      request(app.getHttpServer()).get(`/api/quality/nonconformances/${nonconformanceId}/rework-work-orders`).set('Cookie', cookie);
    const defaults = (operations: { routingOperationId: number; isDefault: boolean }[]) =>
      operations.filter((row) => row.isDefault).map((row) => row.routingOperationId);

    it('⭐ 9개 중 5개를 발행하면 남은 4개와 그 W/O 가 보이고, 받은 ETag 로 4개까지만 발행된다', async () => {
      const before = await summary(ncIds.lookup).expect(200);
      expect(before.body).toMatchObject({ decidedQty: 9, issuedQty: 0, remainingQty: 9, uomId: Number(ids.uom), blockedCode: null, workOrders: [] });
      const first = await issue(ncIds.lookup, before.headers.etag).send(body({ orderQty: 5 })).expect(201);

      const after = await summary(ncIds.lookup).expect(200);
      expect(after.body).toMatchObject({ decidedQty: 9, issuedQty: 5, remainingQty: 4, blockedCode: null });
      expect(after.body.workOrders).toEqual([{
        workOrderId: first.body.workOrderId, workOrderNo: first.body.workOrderNo, statusCode: 'PLANNED', orderQty: 5, createdAt: expect.any(String),
      }]);

      const over = await issue(ncIds.lookup, after.headers.etag).send(body({ orderQty: 5 })).expect(409);
      expect(over.body).toMatchObject({ code: 'DISPOSITION_QTY_EXCEEDED' });
      await issue(ncIds.lookup, after.headers.etag).send(body({ orderQty: 4 })).expect(201);
      const full = await summary(ncIds.lookup).expect(200);
      expect(full.body).toMatchObject({ issuedQty: 9, remainingQty: 0, blockedCode: 'FULLY_ISSUED' });
      expect(full.body.workOrders).toHaveLength(2);
    });

    it('취소한 재작업 W/O 는 실적을 남긴 만큼만 발행한 수량으로 센다', async () => {
      const issued = await issue(ncIds.cancelled, 1).send(body({ orderQty: 5 })).expect(201);
      const workOrderId = BigInt(issued.body.workOrderId);
      await prisma.production_result.create({ data: {
        production_result_no: `${PREFIX}-PR`, work_order_id: workOrderId, result_sequence: 1, good_qty: 2, uom_id: ids.uom,
        result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: ids.worker, status_code: 'CONFIRMED', idempotency_key: randomUUID(),
      } });
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CANCELLED' } });

      const response = await summary(ncIds.cancelled).expect(200);
      expect(response.body).toMatchObject({ decidedQty: 9, issuedQty: 2, remainingQty: 7, workOrders: [{ statusCode: 'CANCELLED', orderQty: 5 }] });
    });

    it('고를 공정은 그 품목의 확정 · 유효 Routing 공정뿐이고, 나온 공정은 모두 발행된다', async () => {
      const { body: view } = await summary(ncIds.operations).expect(200);
      const listed = (view.operations as { routingOperationId: number }[]).map((row) => row.routingOperationId);
      expect(listed).toEqual([Number(ids.operation), Number(ids.repairOperation)]);
      expect(view.operations[0]).toEqual({
        routingOperationId: Number(ids.operation), operationSeq: 10, operationName: '재작업', nameKo: null, nameVi: null,
        routingCode: `${PREFIX}-RT`, routingVersion: 1, isDefault: true,
      });
      for (const routingOperationId of listed) {
        const { headers } = await summary(ncIds.operations).expect(200);
        await issue(ncIds.operations, headers.etag).send(body({ routingOperationId, orderQty: 1 })).expect(201);
      }
    });

    it('불량이 난 W/O 의 공정이 기본값이고, Rev 가 바뀌면 새 Rev 의 같은 공정이 기본값이다', async () => {
      const source = await prisma.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: ids.operation }, include: { routing: true } });
      const { routing_id: routingId, item_id: itemId, routing_code: routingCode } = source.routing;
      await prisma.routing.update({ where: { routing_id: routingId }, data: { status_code: 'OBSOLETE' } });
      try {
        // 남은 수리용 Routing 공정은 순번 · 공정이 같아도 다른 Routing 이라 기본값이 되지 않는다.
        const gone = await summary(ncIds.stale).expect(200);
        expect(gone.body.operations).toHaveLength(1);
        expect(defaults(gone.body.operations)).toEqual([]);

        const revised = await prisma.routing.create({ data: {
          item_id: itemId, routing_code: routingCode, routing_version: 2, status_code: 'CONFIRMED',
          routing_operation: { create: [
            { operation_seq: 10, process_id: source.process_id, operation_name: '재작업 Rev 2' },
            { operation_seq: 20, process_id: source.process_id, operation_name: '다음 순번' },
          ] },
        }, include: { routing_operation: { orderBy: { operation_seq: 'asc' } } } });
        const next = await summary(ncIds.stale).expect(200);
        expect(defaults(next.body.operations)).toEqual([Number(revised.routing_operation[0].routing_operation_id)]);
      } finally {
        await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: routingCode, routing_version: 2 } } });
        await prisma.routing.deleteMany({ where: { routing_code: routingCode, routing_version: 2 } });
        await prisma.routing.update({ where: { routing_id: routingId }, data: { status_code: 'CONFIRMED' } });
      }
    });

    it('발행할 수 없는 까닭을 낸다 — 재작업 처분 없음 · W/O 에서 난 불량 아님 · 쓸 공정 없음', async () => {
      expect((await summary(ncIds.scrapOnly).expect(200)).body.blockedCode).toBe('NO_REWORK_DECISION');
      expect((await summary(ncIds.noWorkOrder).expect(200)).body.blockedCode).toBe('NOT_FROM_WORK_ORDER');

      const usable = { routing_operation_id: { in: [ids.operation, ids.repairOperation] } };
      await prisma.routing_operation.updateMany({ where: usable, data: { mes_managed: false } });
      try {
        expect((await summary(ncIds.stale).expect(200)).body).toMatchObject({ blockedCode: 'NO_USABLE_OPERATION', operations: [] });
      } finally {
        await prisma.routing_operation.updateMany({ where: usable, data: { mes_managed: true } });
      }
    });

    it('없는 부적합이면 404 다', async () => {
      await summary(999_999_999).expect(404);
    });
  });

  // ─────────────────────────────── 픽스처 ───────────────────────────────

  async function login(loginId: string): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function makeUser(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '재작업발행자', status_code: 'EMPLOYED' },
    });
    ids.user = user.app_user_id;
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '재작업발행용' } });
    await prisma.role_permission.create({
      data: { role_id: role.role_id, permission_code: PERMISSION },
    });
    /* 발행된 W/O 를 조회로 되읽는 시험이 있어 생산 조회 권한도 준다. */
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-04' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = await login(LOGIN_ID);
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '재작업법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '재작업사업부',
      },
    });
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '재작업공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const uom = await prisma.uom.findFirstOrThrow();
    ids.uom = uom.uom_id;
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-IT`,
        item_name: '재작업품목',
        item_type_code: 'FINISHED_GOODS',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
      },
    });
    ids.item = item.item_id;
    const process = await prisma.process.create({
      data: { plant_id: plant.plant_id, process_code: `${PREFIX}-PR`, process_name: '재작업공정', process_type_code: 'MOLDING' },
    });
    // 재작업 공정은 그 품목의 사용 중인(확정·유효 기간 안) Routing 공정이어야 한다.
    const routing = await prisma.routing.create({
      data: {
        item_id: item.item_id,
        routing_code: `${PREFIX}-RT`,
        routing_version: 1,
        status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'),
        is_default: true,
      },
    });
    const operation = await prisma.routing_operation.create({
      data: {
        routing_id: routing.routing_id,
        operation_seq: 10,
        process_id: process.process_id,
        operation_name: '재작업',
      },
    });
    ids.operation = operation.routing_operation_id;
    await rejectedOperations(item.item_id, process.process_id);
    const bom = await prisma.bom.create({
      data: {
        parent_item_id: item.item_id,
        bom_code: `${PREFIX}-BOM`,
        bom_version: 1,
        status_code: 'ACTIVE',
        effective_from: new Date('2026-01-01T00:00:00.000Z'),
        base_qty: 1,
        base_uom_id: uom.uom_id,
      },
    });
    const order = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO`,
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        item_id: item.item_id,
        order_qty: 100,
        uom_id: uom.uom_id,
        status_code: 'CONFIRMED',
      },
    });
    const plan = await prisma.production_plan.create({
      data: {
        production_order_id: order.production_order_id,
        plan_no: `${PREFIX}-PP`,
        plan_date: new Date('2026-09-21T00:00:00.000Z'),
        planned_qty: 100,
        uom_id: uom.uom_id,
        bom_id: bom.bom_id,
        routing_id: routing.routing_id,
        status_code: 'CONFIRMED',
      },
    });
    ids.plan = plan.production_plan_id;
    const workOrder = await prisma.work_order.create({
      data: {
        work_order_no: `${PREFIX}-WO`,
        production_plan_id: plan.production_plan_id,
        routing_operation_id: operation.routing_operation_id,
        item_id: item.item_id,
        order_qty: 100,
        uom_id: uom.uom_id,
        status_code: 'IN_PROGRESS',
      },
    });
    ids.workOrder = workOrder.work_order_id;
    ids.plant = plant.plant_id;
    ids.worker = (await prisma.worker.create({ data: {
      worker_no: `${PREFIX}-W`, worker_name: '재작업자', business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED',
    } })).worker_id;
  }

  /** 부적합 하나 — 대상 LOT 한 줄과 재작업 판정들을 함께 세운다. */
  async function makeNc(
    key: string,
    options: { affectedQty: number; rework: number[]; scrap?: number; withWorkOrder?: boolean },
  ): Promise<void> {
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT-${key}`,
        item_id: ids.item,
        plant_id: ids.plant,
        uom_id: ids.uom,
        initial_qty: options.affectedQty,
        status_code: 'DEFECTIVE',
        lot_type_code: 'PRODUCTION',
        source_type_code: 'WORK_ORDER',
        source_id: ids.workOrder,
      },
    });
    if (key === 'rework') ids.lotRework = lot.lot_id;
    const nc = await prisma.nonconformance.create({
      data: {
        nonconformance_no: `${PREFIX}-NC-${key}`,
        item_id: ids.item,
        severity_code: 'MAJOR',
        description: `${PREFIX} ${key}`,
        status_code: 'PENDING_DECISION',
        opened_at: new Date('2026-09-01T00:00:00.000Z'),
        version_no: 1,
        work_order_id: options.withWorkOrder === false ? null : ids.workOrder,
      },
    });
    ncIds[key] = Number(nc.nonconformance_id);
    await prisma.nonconformance_lot.create({
      data: {
        nonconformance_id: nc.nonconformance_id,
        lot_id: lot.lot_id,
        affected_qty: options.affectedQty,
        uom_id: ids.uom,
        quality_status_before_code: 'NORMAL',
        quality_status_after_code: 'DEFECTIVE',
      },
    });
    for (const qty of options.rework) {
      await prisma.disposition_decision.create({
        data: {
          nonconformance_id: nc.nonconformance_id,
          disposition_type_code: 'REWORK',
          decision_qty: qty,
          uom_id: ids.uom,
          reason: `${PREFIX} 재작업 판정`,
          decided_by: ids.user,
          decided_at: new Date('2026-09-02T00:00:00.000Z'),
        },
      });
    }
    if (options.scrap !== undefined) {
      await prisma.disposition_decision.create({
        data: {
          nonconformance_id: nc.nonconformance_id,
          disposition_type_code: 'SCRAP',
          decision_qty: options.scrap,
          uom_id: ids.uom,
          reason: `${PREFIX} 폐기 판정`,
          decided_by: ids.user,
          decided_at: new Date('2026-09-02T00:00:00.000Z'),
        },
      });
    }
  }

  async function makeNonconformances(): Promise<void> {
    await makeNc('rework', { affectedQty: 100, rework: [60] });
    /* 판정 30 인데 31 을 발행하려 한다 — 잔량 초과 갈래. */
    await makeNc('exceed', { affectedQty: 100, rework: [30] });
    /* 폐기 판정만 있다 — 재작업 근거가 없다. */
    await makeNc('scrapOnly', { affectedQty: 50, rework: [], scrap: 50 });
    /* 원천 W/O 가 없다 — 승계할 생산계획이 없다. */
    await makeNc('noWorkOrder', { affectedQty: 50, rework: [50], withWorkOrder: false });
    await makeNc('stale', { affectedQty: 50, rework: [50] });
    await makeNc('lookup', { affectedQty: 9, rework: [9] });
    await makeNc('cancelled', { affectedQty: 9, rework: [9] });
    await makeNc('operations', { affectedQty: 9, rework: [9] });
  }

  /** FK 역순으로 지운다. `beforeAll`·`afterAll` 둘 다 부른다(자가 치유). */
  async function cleanup(): Promise<void> {
    const byItem = { item: { item_code: { startsWith: `${PREFIX}-IT` } } };
    /*
     * ⛔ **부적합과 W/O 는 서로를 가리킨다** — `nonconformance.work_order_id` → `work_order` 와
     *    `work_order.rework_source_nonconformance_id` → `nonconformance` 가 함께 있어 어느 쪽을
     *    먼저 지워도 FK 에 막힌다. 고리를 먼저 끊고(W/O 축을 null 로) 지운다. 끊지 않으면
     *    `afterAll` 이 죽어 잔재가 남고, 다음 실행의 `beforeAll` 까지 계속 빨개진다.
     */
    await prisma.nonconformance.updateMany({ where: byItem, data: { work_order_id: null } });
    await prisma.production_result.deleteMany({ where: { work_order: byItem } });
    /* 발행된 재작업 W/O 와 원천 W/O 를 함께 — 품목으로 건다(발행분은 번호를 채번이 짓는다). */
    await prisma.work_order.deleteMany({ where: { item: { item_code: { startsWith: `${PREFIX}-IT` } } } });
    await prisma.disposition_decision.deleteMany({ where: { nonconformance: byItem } });
    await prisma.nonconformance_lot.deleteMany({ where: { nonconformance: byItem } });
    await prisma.nonconformance.deleteMany({ where: byItem });
    await prisma.lot.deleteMany({ where: { lot_no: { startsWith: `${PREFIX}-LOT-` } } });
    await prisma.production_plan.deleteMany({ where: { plan_no: { startsWith: `${PREFIX}-` } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: `${PREFIX}-` } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: `${PREFIX}-` } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: `${PREFIX}-` } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: `${PREFIX}-` } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: `${PREFIX}-` } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: `${PREFIX}-IT` } } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-W` } });
    await prisma.plant.deleteMany({ where: { plant_code: `${PREFIX}-P` } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: `${PREFIX}-BU` } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: `${PREFIX}-LE` } });

    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user !== null) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role !== null) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }

  /**
   * 고를 수 없는 공정들 — 다른 품목의 확정 Routing · 이 품목의 초안·폐기 Routing · 이 품목의 기간 전·기간 지난 Routing.
   * 그리고 고를 수 있는 이 품목의 기본이 아닌 확정 Routing(수리용) 공정 하나.
   */
  async function rejectedOperations(itemId: bigint, processId: bigint): Promise<void> {
    const other = await prisma.item.create({ data: {
      item_code: `${PREFIX}-IT-OTHER`, item_name: '다른품목', item_type_code: 'FINISHED_GOODS', base_uom_id: ids.uom,
    } });
    const operationOf = async (code: string, data: { item_id: bigint; status_code: string; effective_from?: Date; effective_to?: Date }) => {
      const routing = await prisma.routing.create({ data: {
        routing_code: `${PREFIX}-${code}`, routing_version: 1, effective_from: new Date('2026-01-01T00:00:00.000Z'), ...data,
      } });
      return (await prisma.routing_operation.create({ data: {
        routing_id: routing.routing_id, operation_seq: 10, process_id: processId, operation_name: code,
      } })).routing_operation_id;
    };
    ids.otherItemOperation = await operationOf('RT-OTHER', { item_id: other.item_id, status_code: 'CONFIRMED' });
    ids.draftOperation = await operationOf('RT-DRAFT', { item_id: itemId, status_code: 'DRAFT' });
    ids.obsoleteOperation = await operationOf('RT-OBS', { item_id: itemId, status_code: 'OBSOLETE' });
    ids.futureOperation = await operationOf('RT-FUT', {
      item_id: itemId, status_code: 'CONFIRMED', effective_from: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    });
    ids.repairOperation = await operationOf('RT-REPAIR', { item_id: itemId, status_code: 'CONFIRMED' });
    ids.expiredOperation = await operationOf('RT-EXP', {
      item_id: itemId, status_code: 'CONFIRMED', effective_to: new Date('2026-02-01T00:00:00.000Z'),
    });
  }
});
