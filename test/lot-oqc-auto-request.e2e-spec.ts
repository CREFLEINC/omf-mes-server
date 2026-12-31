/** 공장별 품목 OQC 자동 의뢰(사용자 결정 2026-12-21) — 켠 (공장, 품목)의 생산 LOT 은 LOT 완료 때 OQC 의뢰가 선다. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

describe('LOT 완료 때 OQC 의뢰 자동 생성 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let planVersionId: bigint;
  let planId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-OQC`, inspection_plan_name: 'OQC', inspection_type_code: 'OQC', item_id: f.ids.itemA,
      inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', effective_from: new Date('2026-01-01T00:00:00.000Z'), status_code: 'CONFIRMED' } },
    }, include: { inspection_plan_version: true } });
    planId = plan.inspection_plan_id;
    planVersionId = plan.inspection_plan_version[0].inspection_plan_version_id;
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await prisma.item_oqc_setting.deleteMany({ where: { plant_id: f.ids.plant } });
    await app.close();
  });

  beforeEach(async () => {
    await prisma.item_oqc_setting.deleteMany({ where: { plant_id: f.ids.plant } });
    await prisma.inspection_plan.update({ where: { inspection_plan_id: planId }, data: { default_skip: false } });
  });

  /** 라인에서 나온 생산 LOT — 실적 배분만 있다. 계획 수량을 채운 LOT 이라 미달 사유 없이 완료된다. */
  async function producedLot(goodQty: number) {
    const made = await f.lot({ balances: [] });
    await prisma.lot.update({ where: { lot_id: BigInt(made.lotId) }, data: { lot_type_code: 'PRODUCTION', initial_qty: goodQty } });
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: f.pop.workerNo } });
    const result = await prisma.production_result.create({ data: {
      production_result_no: `${f.run}-R-${made.lotId}`, work_order_id: f.ids.workOrder, result_sequence: made.lotId, good_qty: goodQty, uom_id: f.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: `${f.run}-R-${made.lotId}`,
    } });
    await prisma.production_result_lot_allocation.create({ data: {
      production_result_id: result.production_result_id, lot_id: BigInt(made.lotId), allocated_qty: goodQty, uom_id: f.ids.uom,
    } });
    return made;
  }

  const turnOn = (enabled = true) => prisma.item_oqc_setting.create({ data: { plant_id: f.ids.plant, item_id: f.ids.itemA, enabled } });
  const complete = (lotId: number): request.Test => f.asTerminal(
    f.http().post(`/api/trace/lots/${lotId}:complete`).set('Idempotency-Key', randomUUID())
      .send({ businessDate: '2026-12-21', occurredAt: '2026-12-21T05:00:00.000Z' }),
    f.pop,
  );
  const requestsOf = (lotId: number) => prisma.inspection_request.findMany({ where: { lot_id: BigInt(lotId), inspection_type_code: 'OQC' } });

  it('켠 품목의 생산 LOT 을 완료하면 OQC 의뢰가 검사 대기로 선다 — 수량은 LOT 의 실적 배분 합이다', async () => {
    await turnOn();
    const lot = await producedLot(30);

    await expectOnceAfterFailure(prisma, sameKey(() => complete(lot.lotId)), 200);

    expect(await requestsOf(lot.lotId)).toMatchObject([{
      target_type_code: 'LOT', status_code: 'REQUESTED', inspection_plan_version_id: planVersionId, item_id: f.ids.itemA,
    }]);
    expect(Number((await requestsOf(lot.lotId))[0].target_qty)).toBe(30);
  });

  it('지정하지 않았거나 꺼 둔 품목은 의뢰가 서지 않는다', async () => {
    const none = await producedLot(30);
    await complete(none.lotId).expect(200);
    await turnOn(false);
    const off = await producedLot(30);
    await complete(off.lotId).expect(200);

    expect(await requestsOf(none.lotId)).toEqual([]);
    expect(await requestsOf(off.lotId)).toEqual([]);
  });

  it('다른 공장에서 켠 지정은 이 공장 LOT 에 쓰이지 않는다', async () => {
    await prisma.item_oqc_setting.create({ data: { plant_id: f.ids.plant2, item_id: f.ids.itemA, enabled: true } });
    const lot = await producedLot(30);

    await complete(lot.lotId).expect(200);

    expect(await requestsOf(lot.lotId)).toEqual([]);
    await prisma.item_oqc_setting.deleteMany({ where: { plant_id: f.ids.plant2 } });
  });

  it('OQC 기준이 「기본 생략」이면 의뢰를 세우지 않는다', async () => {
    await turnOn();
    await prisma.inspection_plan.update({ where: { inspection_plan_id: planId }, data: { default_skip: true } });
    const lot = await producedLot(30);

    await complete(lot.lotId).expect(200);

    expect(await requestsOf(lot.lotId)).toEqual([]);
  });

  it('이미 POP 에서 판정해 의뢰가 있는 LOT 은 의뢰를 하나 더 세우지 않는다', async () => {
    await turnOn();
    const lot = await producedLot(30);
    await prisma.inspection_request.create({ data: {
      inspection_request_no: `IRQ-${randomUUID()}`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: BigInt(lot.lotId), lot_id: BigInt(lot.lotId),
      item_id: f.ids.itemA, target_qty: 30, uom_id: f.ids.uom, status_code: 'COMPLETED', requested_at: new Date(),
    } });

    await complete(lot.lotId).expect(200);

    expect(await requestsOf(lot.lotId)).toHaveLength(1);
  });

  it('자동으로 선 의뢰에 POP 판정이 이어진다 — 의뢰는 하나로 남고 판정 라운드가 붙는다', async () => {
    await turnOn();
    const lot = await producedLot(30);
    await complete(lot.lotId).expect(200);

    await f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ lotId: lot.lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-21T06:00:00.000Z' }).expect(201);

    const rows = await prisma.inspection_request.findMany({ where: { lot_id: BigInt(lot.lotId), inspection_type_code: 'OQC' }, include: { inspection_result: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status_code: 'COMPLETED' });
    expect(rows[0].inspection_result).toHaveLength(1);
  });

  it('자동으로 선 의뢰가 OQC 대기 목록에 뜬다 — POP 과 관리웹 모두, 판정하면 대기에서 빠진다', async () => {
    await turnOn();
    const lot = await producedLot(30);
    await complete(lot.lotId).expect(200);
    const query = { inspectionTypeCode: 'OQC', pendingOnly: true, size: 100 };
    const pop = await f.asTerminal(f.http().get('/api/quality/inspection-requests').query(query), f.pop).expect(200);
    const web = await f.asSession(f.http().get('/api/quality/inspection-requests').query(query)).expect(200);

    for (const body of [pop.body, web.body]) {
      expect(body.items.find((row: { lotNo: string | null }) => row.lotNo === lot.lotNo)).toMatchObject({
        targetTypeCode: 'LOT', statusCode: 'REQUESTED', itemId: Number(f.ids.itemA), lotId: lot.lotId,
      });
    }
    const requestId = web.body.items.find((row: { lotNo: string | null }) => row.lotNo === lot.lotNo).inspectionRequestId;
    await f.asSession(f.http().get(`/api/quality/inspection-requests/${requestId}`)).expect(200);
    await f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ lotId: lot.lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-21T06:00:00.000Z' }).expect(201);
    const after = await f.asSession(f.http().get('/api/quality/inspection-requests').query(query)).expect(200);
    expect(after.body.items.some((row: { lotNo: string | null }) => row.lotNo === lot.lotNo)).toBe(false);
  });

  describe('관리웹 계정 판정', () => {
    const webJudge = (lotId: number, extra: Record<string, unknown> = {}, workerNo?: string) => {
      const test = f.asSession(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()))
        .send({ lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-21T06:00:00.000Z', ...extra });
      return workerNo === undefined ? test : test.set('X-Worker-No', workerNo);
    };

    it('자동으로 선 의뢰를 계정이 판정한다 — 검사자는 헤더의 작업자이고 LOT 이 정상이 된다', async () => {
      await turnOn();
      const lot = await producedLot(30);
      await complete(lot.lotId).expect(200);

      const { body } = await webJudge(lot.lotId, {}, f.pop.workerNo).expect(201);

      expect(body).toMatchObject({ round: 1, overallJudgmentCode: 'ACCEPTED', lotStatusCode: 'NORMAL' });
      const rows = await prisma.inspection_request.findMany({ where: { lot_id: BigInt(lot.lotId), inspection_type_code: 'OQC' }, include: { inspection_result: true } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status_code: 'COMPLETED' });
      expect(rows[0].inspection_result[0]).toMatchObject({ terminal_id: null, inspector_id: f.pop.workerId });
    });

    /** 작업자가 연결되지 않은 계정 — 판정 권한(W-04-03)만 있고, 데이터 범위는 주어진 공장으로 묶는다. */
    async function accountCookie(tag: string, plantId?: bigint): Promise<string> {
      const name = `${f.run}-${tag}`;
      const user = await prisma.app_user.create({ data: { login_id: name, user_name: name, status_code: 'EMPLOYED' } });
      const role = await prisma.role.create({ data: { role_code: name, role_name: name } });
      await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-04-03' } });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      if (plantId !== undefined) await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, business_unit_id: f.ids.unit, plant_id: plantId } });
      return `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
    }
    const judgeWith = (cookie: string, lotId: number, workerNo?: string) => {
      const test = f.http().post('/api/quality/lot-oqc-inspections').set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-21T06:00:00.000Z' });
      return workerNo === undefined ? test : test.set('X-Worker-No', workerNo);
    };

    it('검사자를 풀 수 없으면 400 이다 — 헤더도 계정 작업자도 없을 때', async () => {
      const lot = await producedLot(30);
      await complete(lot.lotId).expect(200);

      const { body } = await judgeWith(await accountCookie('NOWORKER'), lot.lotId).expect(400);

      expect(body.errors[0]).toMatchObject({ field: 'X-Worker-No', code: 'REQUIRED' });
    });

    it('계정 데이터 범위 밖 공장의 LOT 은 403 이다', async () => {
      const lot = await producedLot(30);
      await complete(lot.lotId).expect(200);

      await judgeWith(await accountCookie('OUTSIDE', f.ids.plant2), lot.lotId, f.pop.workerNo).expect(403);
    });
  });
});
