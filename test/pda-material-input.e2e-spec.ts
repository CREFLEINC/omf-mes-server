/**
 * PDA 생산 자재 투입(사용자 결정 2026-12-26) — 지금 작업 창고가 생산 창고인 PDA 가 공정 배정 없이 단말 공장의 진행 중 W/O 에 투입한다.
 * PDA 에만 거는 조건은 둘이다: 작업 중인(열린 세션이 있는) W/O 에만 투입하고, 출고하지 않은 봉지는 그 PDA 에 지정된 창고의 것만 대신 출고한다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MOBILE_INPUT_WAREHOUSE_MESSAGE } from '../src/auth/terminal-mobile-input-scope';
import { PrismaService } from '../src/prisma/prisma.service';
import { MOBILE_NOT_STARTED_MESSAGE, MOBILE_OTHER_WAREHOUSE_MESSAGE } from '../src/production/material-consumption/input-judgment';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };
type Pda = { terminalId: bigint; token: string; workerNo: string };

describe('PDA 생산 자재 투입 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  /** 생산 창고 G 만 지정 · G 와 H 를 지정 · H 만 지정 · 자재 창고가 기본이고 G 도 지정 · 다른 공장. */
  let pdaG: Pda, pdaBoth: Pda, pdaH: Pda, pdaMaterial: Pda, pdaOtherPlant: Pda;
  let pop: PopTerminal;
  let h = { warehouseId: 0n, locationId: 0n };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `PMI${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();

    const { plant, unit } = fx.wip.ids;
    h = await warehouse('H', 'PRODUCTION', plant);
    const material = await warehouse('M', 'MATERIAL', plant);
    const home = await prisma.plant.findUniqueOrThrow({ where: { plant_id: plant } });
    const otherPlant = await prisma.plant.create({ data: {
      legal_entity_id: home.legal_entity_id, plant_code: `${fx.prefix}-P2`, plant_name: '다른 공장', timezone_code: home.timezone_code,
    } });
    const foreign = await warehouse('F', 'PRODUCTION', otherPlant.plant_id);
    pdaG = await pda('G', plant, [fx.ids.g]);
    pdaBoth = await pda('GH', plant, [fx.ids.g, h.warehouseId]);
    pdaH = await pda('H', plant, [h.warehouseId]);
    pdaMaterial = await pda('MG', plant, [material.warehouseId, fx.ids.g]);
    // 사번은 단말 공장의 작업자여야 한다 — 다른 공장 PDA 가 사번이 아니라 W/O 범위에서 걸리는지 보려면 그 공장 작업자가 있어야 한다.
    const foreignWorker = await prisma.worker.create({ data: {
      worker_no: `${fx.prefix}-W2`, worker_name: '다른 공장 작업자', business_unit_id: unit, plant_id: otherPlant.plant_id, status_code: 'EMPLOYED',
    } });
    pdaOtherPlant = { ...await pda('F', otherPlant.plant_id, [foreign.warehouseId]), workerNo: foreignWorker.worker_no };
    pop = await fx.pop('INPUT', { can_input_material: true });

    async function warehouse(code: string, type: string, plantId: bigint) {
      const row = await prisma.warehouse.create({ data: {
        plant_id: plantId, business_unit_id: unit, warehouse_code: `${fx.prefix}-${code}`, warehouse_name: `${fx.prefix} 창고 ${code}`,
        warehouse_type_code: type, management_level_code: 'LOCATION',
      } });
      const location = await prisma.location.create({ data: {
        warehouse_id: row.warehouse_id, location_code: `${fx.prefix}-${code}-S01`, location_name: `${fx.prefix} 선반 ${code}`, location_type_code: 'BIN',
      } });
      return { warehouseId: row.warehouse_id, locationId: location.location_id };
    }
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 첫 창고가 기본 창고(작업 창고를 고르지 않았을 때의 작업 창고)다. */
  async function pda(code: string, plantId: bigint, warehouseIds: bigint[]): Promise<Pda> {
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-${fx.run}-PDA-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING',
      warehouse_id: warehouseIds[0], terminal_extra_warehouse: { create: warehouseIds.slice(1).map((id) => ({ warehouse_id: id })) },
    } });
    return {
      terminalId: terminal.terminal_id, workerNo: fx.wip.workerNo,
      token: app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId) }),
    };
  }
  const asPda = (test: request.Test, device: Pda, workWarehouseId?: bigint): request.Test => {
    const signed = test.set('Authorization', `Bearer ${device.token}`).set('X-Worker-No', device.workerNo);
    return workWarehouseId === undefined ? signed : signed.set('X-Warehouse-Id', String(workWarehouseId));
  };
  const inputBody = (workOrderId: bigint, lot: Lot, qty: number) => ({
    workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: AT(5),
  });
  const post = (path: string, body: object) => fx.http().post(path).set('Idempotency-Key', randomUUID()).send(body);
  const input = (device: Pda, workOrderId: bigint, lot: Lot, qty: number) =>
    asPda(post('/api/production/material-consumptions', inputBody(workOrderId, lot, qty)), device);
  const popInput = (workOrderId: bigint, lot: Lot, qty: number) =>
    fx.asPop(post('/api/production/material-consumptions', inputBody(workOrderId, lot, qty)), pop);
  const cancel = (device: Pda, consumptionId: number) =>
    asPda(post(`/api/production/material-consumptions/${consumptionId}:cancel`, { reasonCode: 'WRONG_LOT', occurredAt: AT(6) }), device);
  const check = async (device: Pda, workOrderId: bigint, lot: Lot) =>
    (await asPda(fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lot.lotId) }), device).expect(200)).body;
  const inputsOf = (workOrderId: bigint) => prisma.material_consumption.count({ where: { work_order_id: workOrderId } });

  /** 배포한 W/O — `started` 면 POP 이 작업을 시작해 세션이 열려 있다. */
  async function workOrder(started = true): Promise<bigint> {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    if (started) await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: pop.terminalId, started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    return workOrderId;
  }
  /** 생산 창고 선반에 있고 출고하지 않은 봉지. */
  async function stocked(qty: number, locationId: bigint): Promise<Lot> {
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, qty, locationId);
    return lot;
  }
  /** 투입 화면이 부르는 일곱 경로 — supertest 는 만든 순서대로 하나씩 보내야 해서 부르는 함수로 준다. */
  function sevenPaths(device: Pda, workOrderId: bigint, lot: Lot, consumptionId: number, workWarehouseId?: bigint): (() => request.Test)[] {
    const get = (path: string, query: Record<string, string | number> = {}) => () => asPda(fx.http().get(path).query(query), device, workWarehouseId);
    const id = Number(workOrderId);
    return [
      get('/api/production/work-orders', { open: 'true' }),
      get('/api/production/work-sessions', { workOrderId: id }),
      get(`/api/production/work-orders/${id}/issued-lots`),
      get('/api/production/material-consumptions', { workOrderId: id }),
      get(`/api/production/work-orders/${id}/input-check`, { lotId: Number(lot.lotId) }),
      () => asPda(post('/api/production/material-consumptions', inputBody(workOrderId, lot, 1)), device, workWarehouseId),
      () => asPda(post(`/api/production/material-consumptions/${consumptionId}:cancel`, { reasonCode: 'WRONG_QTY', occurredAt: AT(6) }), device, workWarehouseId),
    ];
  }

  describe('읽기', () => {
    it('생산 창고를 작업 창고로 고른 PDA 는 공정 배정 없이 단말 공장의 열린 W/O 와 그 세션 · 출고 LOT 을 읽는다', async () => {
      const workOrderId = await workOrder();
      const lot = await fx.issuedLot(workOrderId, 30, AT(0));
      const get = (path: string, query: Record<string, string | number> = {}) => asPda(fx.http().get(path).query(query), pdaG).expect(200);

      const list = await get('/api/production/work-orders', { open: 'true', size: 100 });
      expect((list.body.items as { workOrderId: number }[]).map((row) => row.workOrderId)).toContain(Number(workOrderId));
      expect((await get('/api/production/work-sessions', { workOrderId: Number(workOrderId) })).body.items).toHaveLength(1);
      const issued = await get(`/api/production/work-orders/${workOrderId}/issued-lots`);
      expect((issued.body.items as { lotId: number }[]).map((row) => row.lotId)).toEqual([Number(lot.lotId)]);
    });

    it('PDA 의 W/O 고르기 목록은 생산라인 · 계획일 · 교대를 이름과 함께 싣는다 — PDA 는 그 마스터를 읽지 못한다', async () => {
      const workOrderId = await workOrder();
      const shift = await prisma.shift.create({ data: {
        plant_id: fx.wip.ids.plant, shift_code: `${fx.prefix}-${randomUUID().slice(0, 4)}`, shift_name: '야간', crosses_midnight: true,
        start_time: new Date('1970-01-01T20:00:00.000Z'), end_time: new Date('1970-01-01T08:00:00.000Z'),
      } });
      const stored = await prisma.work_order.update({
        where: { work_order_id: workOrderId }, data: { planned_shift_id: shift.shift_id },
        include: { production_line: true, production_plan: true },
      });

      const list = await asPda(fx.http().get('/api/production/work-orders').query({ open: 'true', size: 100 }), pdaG).expect(200);
      expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders')(list.body)).toBe(true);
      const row = (list.body.items as { workOrderId: number }[]).find((item) => item.workOrderId === Number(workOrderId));
      expect(row).toMatchObject({
        planDate: stored.production_plan?.plan_date.toISOString().slice(0, 10),
        plannedShift: { shiftId: Number(shift.shift_id), shiftCode: shift.shift_code, shiftName: '야간', startTime: '20:00:00', endTime: '08:00:00' },
        productionLine: {
          productionLineId: Number(stored.production_line_id), lineCode: stored.production_line?.line_code, lineName: stored.production_line?.line_name,
        },
      });
    });

    it('자재 창고를 작업 창고로 고른 PDA 는 일곱 경로가 모두 거절되고, 작업 창고를 생산 창고로 바꾸면 열린다', async () => {
      const workOrderId = await workOrder();
      const [first, second] = [await fx.issuedLot(workOrderId, 30, AT(0)), await fx.issuedLot(workOrderId, 30, AT(0))];
      const consumptionId = (await popInput(workOrderId, first, 30).expect(201)).body.materialConsumptionId as number;

      for (const call of sevenPaths(pdaMaterial, workOrderId, second, consumptionId)) {
        expect((await call().expect(401)).body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: MOBILE_INPUT_WAREHOUSE_MESSAGE })]);
      }
      expect(await inputsOf(workOrderId)).toBe(1);

      for (const call of sevenPaths(pdaMaterial, workOrderId, second, consumptionId, fx.ids.g)) expect((await call()).status).toBeLessThan(300);
    });

    it('PDA 는 다른 공장 W/O 의 세션 · 출고 LOT · 투입 기록을 읽지 못하고 투입도 취소도 못 한다', async () => {
      const workOrderId = await workOrder();
      const [first, second] = [await fx.issuedLot(workOrderId, 30, AT(0)), await fx.issuedLot(workOrderId, 30, AT(0))];
      const consumptionId = (await popInput(workOrderId, first, 30).expect(201)).body.materialConsumptionId as number;

      const [list, ...scoped] = sevenPaths(pdaOtherPlant, workOrderId, second, consumptionId);
      expect((await list().expect(200)).body.items).toEqual([]);
      for (const call of scoped) await call().expect(401);
      expect(await inputsOf(workOrderId)).toBe(1);
      expect((await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(consumptionId) } })).status_code).toBe('RECORDED');
    });

    it('PDA 의 W/O 목록은 open=true 없이는 거절되고, 마감된 W/O 는 까닭을 알리며 거절된다', async () => {
      const workOrderId = await workOrder();
      await asPda(fx.http().get('/api/production/work-orders'), pdaG).expect(401);
      await asPda(fx.http().get('/api/production/work-orders').query({ statusCode: 'CLOSED' }), pdaG).expect(401);

      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: new Date() } });
      const refused = await asPda(fx.http().get('/api/production/work-sessions').query({ workOrderId: Number(workOrderId) }), pdaG).expect(401);
      expect(refused.body.errors[0].message).toContain('마감됐습니다');
      expect((await asPda(fx.http().get(`/api/production/work-orders/${workOrderId}`), pdaG).expect(401)).body.errors[0].message).toContain('마감됐습니다');
    });
  });

  describe('금형 스캔 조회', () => {
    /** 계획 금형이 걸린 작업 중 W/O — 같은 설비의 앞 작업(다른 W/O)도 그 금형을 썼다. */
    async function molded() {
      const code = `${fx.prefix}-${randomUUID().slice(0, 8)}`;
      const machine = await prisma.equipment.create({ data: {
        plant_id: fx.wip.ids.plant, equipment_code: code, equipment_name: '사출기', equipment_type_code: 'MACHINE', status_code: 'IN_SERVICE',
      } });
      const mold = await prisma.mold.create({ data: {
        plant_id: fx.wip.ids.plant, mold_code: code, mold_name: '금형', status_code: 'IN_SERVICE', tool_type_code: 'MOLD',
        pm_trigger_type_code: 'SHOT', guaranteed_shot_count: 100n, current_shot_count: 40n,
      } });
      const [before, workOrderId] = [await workOrder(false), await workOrder()];
      await prisma.work_session.create({ data: {
        work_order_id: before, session_no: 1, terminal_id: pop.terminalId, equipment_id: machine.equipment_id, mold_id: mold.mold_id,
        started_at: new Date('2026-12-07T00:00:00.000Z'), ended_at: new Date('2026-12-07T08:00:00.000Z'), status_code: 'ENDED', idempotency_key: randomUUID(),
      } });
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_equipment_id: machine.equipment_id, planned_mold_id: mold.mold_id } });
      return { workOrderId, moldId: Number(mold.mold_id), code };
    }
    const moldPaths = (device: Pda, target: { workOrderId: bigint; moldId: number; code: string }, workWarehouseId?: bigint) => [
      () => asPda(fx.http().get(`/api/mdm/molds/${target.moldId}`), device, workWarehouseId),
      () => asPda(fx.http().get('/api/mdm/molds').query({ q: target.code }), device, workWarehouseId),
      () => asPda(fx.http().get(`/api/production/work-orders/${target.workOrderId}`), device, workWarehouseId),
    ];

    it('생산 창고 PDA 는 계획 금형의 남은 타수를 읽고, 코드로 금형을 찾고, W/O 상세에서 같은 설비 앞 작업 금형을 읽는다', async () => {
      const target = await molded();
      const [detail, list, order] = moldPaths(pdaG, target);

      expect((await detail().expect(200)).body.mold).toMatchObject({ moldId: target.moldId, moldCode: target.code, availableShotCount: 60 });
      expect((await list().expect(200)).body.items).toEqual([expect.objectContaining({ moldId: target.moldId })]);
      expect((await order().expect(200)).body).toMatchObject({ plannedMoldId: target.moldId, previousMoldId: target.moldId });
    });

    it('자재 창고를 작업 창고로 둔 PDA 는 금형도 W/O 상세도 거절되고, 작업 창고를 생산 창고로 바꾸면 읽는다', async () => {
      const target = await molded();
      for (const call of moldPaths(pdaMaterial, target)) {
        expect((await call().expect(401)).body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: MOBILE_INPUT_WAREHOUSE_MESSAGE })]);
      }
      for (const call of moldPaths(pdaMaterial, target, fx.ids.g)) await call().expect(200);
    });

    it('PDA 는 다른 공장의 금형과 W/O 상세를 읽지 못한다 — 금형 찾기는 단말 공장 것만 준다', async () => {
      const target = await molded();
      const [detail, list, order] = moldPaths(pdaOtherPlant, target);

      await detail().expect(401);
      expect((await list().expect(200)).body.items).toEqual([]);
      await asPda(fx.http().get('/api/mdm/molds').query({ q: target.code, plantId: Number(fx.wip.ids.plant) }), pdaOtherPlant).expect(401);
      await order().expect(401);
    });
  });

  describe('투입 · 취소', () => {
    it('PDA 가 작업 중인 W/O 에 넣은 투입이 POP 투입 목록에 같이 나오고, 보낸 단말이 기록에 남는다', async () => {
      const workOrderId = await workOrder();
      const [byPda, byPop, byWeb] = [await fx.issuedLot(workOrderId, 30, AT(0)), await fx.issuedLot(workOrderId, 20, AT(0)), await fx.issuedLot(workOrderId, 10, AT(0))];

      expect(await check(pdaG, workOrderId, byPda)).toMatchObject({ accepted: true, remainingQty: 30 });
      expect((await input(pdaG, workOrderId, byPda, 30).expect(201)).body).toMatchObject({ terminalId: Number(pdaG.terminalId), inputPathCode: 'SCAN' });
      expect((await popInput(workOrderId, byPop, 20).expect(201)).body).toMatchObject({ terminalId: Number(pop.terminalId) });
      expect((await fx.wip.consumeOnly(workOrderId, byWeb, 10, AT(5)).expect(201)).body).not.toHaveProperty('terminalId');

      const listed = await fx.asPop(fx.http().get('/api/production/material-consumptions').query({ workOrderId: Number(workOrderId) }), pop).expect(200);
      const terminalOf = Object.fromEntries((listed.body.items as { lotId: number; terminalId?: number }[]).map((row) => [row.lotId, row.terminalId]));
      expect(terminalOf).toEqual({ [Number(byPda.lotId)]: Number(pdaG.terminalId), [Number(byPop.lotId)]: Number(pop.terminalId), [Number(byWeb.lotId)]: undefined });
    });

    it('PDA 가 작업 시작 전 W/O 에 투입하면 400 이고 기록이 서지 않는다 · 미리 판정도 같은 문구다 · POP 은 지금처럼 투입한다', async () => {
      const workOrderId = await workOrder(false);
      const lot = await fx.issuedLot(workOrderId, 30, AT(0));

      const refused = await input(pdaG, workOrderId, lot, 30).expect(400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'workOrderId', code: 'STATE_LOCKED', message: MOBILE_NOT_STARTED_MESSAGE })]);
      expect(await check(pdaG, workOrderId, lot)).toEqual({ accepted: false, field: 'workOrderId', code: 'STATE_LOCKED', message: MOBILE_NOT_STARTED_MESSAGE });
      expect(await inputsOf(workOrderId)).toBe(0);

      await popInput(workOrderId, lot, 30).expect(201);
    });

    it('지정 창고 두 곳 중 작업 창고가 아닌 곳에 있는 출고 안 된 봉지를 PDA 가 스캔하면 그 창고에서 출고된다', async () => {
      const workOrderId = await workOrder();
      const bag = await stocked(30, h.locationId);

      expect(await check(pdaBoth, workOrderId, bag)).toMatchObject({ accepted: true, remainingQty: 30 });
      const consumptionId = BigInt((await input(pdaBoth, workOrderId, bag, 30).expect(201)).body.materialConsumptionId as number);
      expect(await fx.onHand(bag.lotId)).toBe(0);
      expect(await prisma.goods_issue.findFirstOrThrow({ where: { auto_consumption_id: consumptionId } })).toMatchObject({ source_warehouse_id: h.warehouseId });
    });

    it('지정되지 않은 생산 창고의 출고 안 된 봉지는 400 이고 재고가 움직이지 않는다 · POP 은 그 봉지를 받는다', async () => {
      const workOrderId = await workOrder();
      const bag = await stocked(30, h.locationId);
      const refusal = { field: 'lotId', code: 'INVALID', message: MOBILE_OTHER_WAREHOUSE_MESSAGE };

      expect(await check(pdaG, workOrderId, bag)).toEqual({ accepted: false, ...refusal });
      expect((await input(pdaG, workOrderId, bag, 30).expect(400)).body.errors).toEqual([expect.objectContaining(refusal)]);
      expect([await fx.onHand(bag.lotId), await inputsOf(workOrderId)]).toEqual([30, 0]);

      await popInput(workOrderId, bag, 30).expect(201);
      expect(await fx.onHand(bag.lotId)).toBe(0);
    });

    it('이 W/O 로 이미 출고된 봉지는 PDA 에 지정되지 않은 창고에서 나왔어도 투입한다', async () => {
      const workOrderId = await workOrder();
      const lot = await fx.issuedLot(workOrderId, 30, AT(0));

      expect(await check(pdaH, workOrderId, lot)).toMatchObject({ accepted: true, remainingQty: 30 });
      await input(pdaH, workOrderId, lot, 30).expect(201);
    });

    it('PDA 가 POP 이 넣은 투입을 취소하고, 취소 기록에 그 PDA 가 남는다', async () => {
      const workOrderId = await workOrder();
      const lot = await fx.issuedLot(workOrderId, 30, AT(0));
      const consumptionId = (await popInput(workOrderId, lot, 30).expect(201)).body.materialConsumptionId as number;

      expect((await cancel(pdaG, consumptionId).expect(200)).body).toMatchObject({ statusCode: 'CANCELLED', terminalId: Number(pop.terminalId) });
      const record = await prisma.material_consumption.findFirstOrThrow({ where: { corrects_consumption_id: BigInt(consumptionId) } });
      expect(record).toMatchObject({ terminal_id: pdaG.terminalId, change_reason_code: 'WRONG_LOT' });
    });
  });
});
