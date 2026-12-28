/**
 * ERP W/O 목록의 「작업지시 목록」 칩 판정 `worklistState` — 응답 칸과 필터(장부 P-142) (e2e).
 *
 * 다섯 판정의 경계 — 저장된 계획·W/O 로만 판정한다(자동 계획 시도 기록은 보지 않는다): 계획 전(기준정보 사유 있음·없음) ·
 * 작성중 계획 · 확정 계획량 모자람 · W/O 0건 · 일부 배포 · 라인 빈 W/O 와 정상 W/O 섞임 · 다른 공장 라인 · W/O 전부 취소 ·
 * 전부 배포(취소 W/O 섞임) · 취소된 오더 · 추적 시스템 연동이 세운 계획의 라인 없는 W/O(완제품 위치 있음·없음)와 전부 취소된 W/O.
 * 칩 건수는 `size=1` 의 total 로 센다(클라이언트와 같다).
 * 조치 필요 까닭 `worklistReasons` 와, 그 까닭이 배포 전제 검사(`releasePlan`)가 실제로 막는 W/O 와 같은지도 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { NumberingService } from '../src/core/numbering/numbering.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { releasePlan } from '../src/production/work-order/release-plan';

const PREFIX = 'WLS204';
const BASE = '/api/planning/production-orders';

interface Row {
  productionOrderNo: string;
  worklistState: string;
  autoPlan: { status: string; reasons: string[] } | null;
  worklistReasons?: { code: string; workOrderCount: number }[];
  masterDataReasons?: string[];
  releasePendingWorkOrderCount: number;
  liveWorkOrderCount: number;
}

describe('ERP W/O 작업지시 목록 칩 판정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  const ids: Record<string, bigint> = {};
  /** 배포 전 W/O 와 그 W/O 의 배포가 막히는지(픽스처가 정한 기대). */
  const pending: { workOrderId: bigint; blocked: boolean }[] = [];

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

  const list = (query: Record<string, unknown>) =>
    request(app.getHttpServer()).get(BASE).query({ plantId: Number(ids.plant), size: 100, ...query }).set('Cookie', cookie);
  const stateOf = (rows: Row[]) => Object.fromEntries(rows.map((row) => [row.productionOrderNo.replace(`${PREFIX}-`, ''), row.worklistState]));

  it('목록 행마다 worklistState 를 싣는다 — 다섯 판정의 경계', async () => {
    const body = (await list({}).expect(200)).body as { items: Row[] };

    expect(stateOf(body.items)).toEqual({
      BEFORE: 'BEFORE_PLAN',
      REVIEW: 'ACTION_REQUIRED',
      DRAFT: 'ACTION_REQUIRED',
      NOWO: 'ACTION_REQUIRED',
      PARTIAL: 'RELEASE_PENDING',
      MIXED: 'ACTION_REQUIRED',
      OTHERPLANT: 'ACTION_REQUIRED',
      ALLCANCELLED: 'ACTION_REQUIRED',
      // 자동 계획을 시도했어도 저장된 계획이 없으면 계획 전이다.
      RERUN: 'BEFORE_PLAN',
      DONE: 'RELEASED',
      CANCEL: 'CANCELLED',
      AUTO: 'RELEASE_PENDING',
      AUTONOFG: 'ACTION_REQUIRED',
      // 연동이 세운 계획의 W/O 가 모두 취소되면 할 일이 없다 — ERP W/O 가 살아 있어도 취소다. 사람이 세운 계획이 있으면 조치 필요다.
      AUTOCANCELLED: 'CANCELLED',
      AUTOREPLAN: 'ACTION_REQUIRED',
    });
  });

  it('조치 필요면 worklistReasons 에 까닭과 W/O 수를 싣는다', async () => {
    const body = (await list({}).expect(200)).body as { items: Row[] };
    const reasons = Object.fromEntries(body.items.map((row) => [row.productionOrderNo.replace(`${PREFIX}-`, ''), row.worklistReasons]));

    expect(reasons).toEqual({
      BEFORE: undefined,
      REVIEW: [{ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 }],
      DRAFT: [{ code: 'DRAFT_PLAN_PENDING', workOrderCount: 0 }],
      NOWO: [{ code: 'NO_LIVE_WORK_ORDER', workOrderCount: 0 }],
      PARTIAL: undefined,
      MIXED: [
        { code: 'WORK_ORDER_LINE_MISSING', workOrderCount: 1 },
        { code: 'WORK_ORDER_LOCATION_MISSING', workOrderCount: 1 },
      ],
      OTHERPLANT: [{ code: 'LINE_PLANT_MISMATCH', workOrderCount: 1 }],
      // W/O 가 모두 취소된 확정 계획은 확정 계획량에서 빠진다 — 잔량이 까닭이다.
      ALLCANCELLED: [{ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 }],
      RERUN: undefined,
      DONE: undefined,
      CANCEL: undefined,
      AUTO: undefined,
      // 라인이 비어도 라인 까닭은 없다 — 완제품 위치만 까닭이다.
      AUTONOFG: [{ code: 'WORK_ORDER_LOCATION_MISSING', workOrderCount: 1 }],
      AUTOCANCELLED: undefined,
      AUTOREPLAN: [{ code: 'PLAN_QTY_REMAINING', workOrderCount: 0 }],
    });
  });

  it('모든 행에 배포 전 W/O 수 / 살아 있는 W/O 수를 싣는다 — 판정과 같은 정의', async () => {
    const body = (await list({}).expect(200)).body as { items: Row[] };
    const counts = Object.fromEntries(body.items.map((row) => [
      row.productionOrderNo.replace(`${PREFIX}-`, ''), `${row.releasePendingWorkOrderCount}/${row.liveWorkOrderCount}`,
    ]));

    expect(counts).toEqual({
      BEFORE: '0/0',
      REVIEW: '0/0',
      DRAFT: '0/0',
      NOWO: '0/0',
      PARTIAL: '1/2',
      MIXED: '3/3',
      OTHERPLANT: '1/1',
      ALLCANCELLED: '0/0',
      RERUN: '0/0',
      DONE: '0/1',
      CANCEL: '0/0',
      AUTO: '1/1',
      AUTONOFG: '1/1',
      AUTOCANCELLED: '0/0',
      AUTOREPLAN: '0/0',
    });
  });

  it('조치 필요는 worklistReasons 가 늘 있고, 까닭이 있으면 조치 필요다', async () => {
    const body = (await list({}).expect(200)).body as { items: Row[] };
    for (const row of body.items) {
      expect({ no: row.productionOrderNo, reasons: (row.worklistReasons?.length ?? 0) > 0 })
        .toEqual({ no: row.productionOrderNo, reasons: row.worklistState === 'ACTION_REQUIRED' });
    }
  });

  it('계획 전 오더에만 계획을 막는 기준정보를 싣는다 — 막는 것이 없으면 키가 없다', async () => {
    const body = (await list({}).expect(200)).body as { items: Row[] };
    const masters = Object.fromEntries(
      body.items.filter((row) => row.masterDataReasons !== undefined).map((row) => [row.productionOrderNo.replace(`${PREFIX}-`, ''), row.masterDataReasons]),
    );
    // BEFORE 의 품목은 기본 BOM 이 없고 Routing 이 확정되지 않았다. RERUN 의 품목은 다 갖췄다.
    // DRAFT·REVIEW 는 같은 품목이지만 계획이 있어 싣지 않는다.
    expect(masters).toEqual({ BEFORE: ['BOM_DEFAULT_REQUIRED', 'ROUTING_REQUIRED'] });
  });

  it('시도했지만 계획이 없고 기준정보가 이제 갖춰졌으면 autoPlan.reasons 가 AUTO_PLAN_RERUN_NEEDED 다', async () => {
    const body = (await list({ q: `${PREFIX}-RERUN` }).expect(200)).body as { items: Row[] };
    expect(body.items.map((row) => row.autoPlan)).toEqual([{ status: 'NEEDS_REVIEW', reasons: ['AUTO_PLAN_RERUN_NEEDED'] }]);
  });

  it('배포 대기·조치 필요 판정이 배포 전제 검사와 같다 — 막힌다고 본 W/O 만 releasePlan 이 400 이다', async () => {
    const numbering = app.get(NumberingService);
    const actual = [];
    for (const row of pending) {
      const blocked = await releasePlan(prisma, numbering, Number(row.workOrderId), 1, { confirmations: undefined, automatic: true }).then(() => false, (error: { getStatus?: () => number }) => {
        if (error.getStatus?.() !== 400) throw error;
        return true;
      });
      actual.push({ workOrderId: row.workOrderId, blocked });
    }
    expect(actual).toEqual(pending);
  });

  it('라인 빈 W/O 라도 오더 품목에 기본 라인이 있으면 라인 까닭이 없다 — releasePlan 도 그 라인으로 채워 막지 않는다 (사용자 결정 2026-12-21)', async () => {
    const link = await prisma.item_production_line.create({ data: { plant_id: ids.plant, item_id: ids.item, production_line_id: ids.line, is_default: true } });
    try {
      const body = (await list({ q: `${PREFIX}-MIXED` }).expect(200)).body as { items: Row[] };
      expect(body.items.map((row) => [row.worklistState, row.worklistReasons])).toEqual([
        ['ACTION_REQUIRED', [{ code: 'WORK_ORDER_LOCATION_MISSING', workOrderCount: 1 }]],
      ]);
      const plan = await releasePlan(prisma, app.get(NumberingService), Number(ids.mixedLineless), 1, { confirmations: undefined, automatic: true });
      expect(Number(plan.row.production_line_id)).toBe(Number(ids.line));

      // 사용 중지한 연결은 안 쓴다 — 다시 라인 까닭이다.
      await prisma.item_production_line.update({ where: { item_production_line_id: link.item_production_line_id }, data: { is_active: false } });
      const stopped = (await list({ q: `${PREFIX}-MIXED` }).expect(200)).body as { items: Row[] };
      expect(stopped.items[0].worklistReasons?.map((reason) => reason.code)).toEqual(['WORK_ORDER_LINE_MISSING', 'WORK_ORDER_LOCATION_MISSING']);
    } finally {
      await prisma.item_production_line.delete({ where: { item_production_line_id: link.item_production_line_id } });
    }
  });

  it('재공창고가 있는 공장의 반제품은 완제품 위치가 비어도 까닭이 아니다 — releasePlan 도 막지 않는다. 연동이 세운 계획은 그대로다 (사용자 결정 2026-12-29)', async () => {
    const reasonsOf = async (key: string) =>
      ((await list({ q: `${PREFIX}-${key}` }).expect(200)).body as { items: Row[] }).items.map((row) => row.worklistReasons?.map((reason) => reason.code));
    const { business_unit_id: unitId } = await prisma.plant.findUniqueOrThrow({ where: { plant_id: ids.plant } });
    const inProcess = await prisma.warehouse.create({ data: {
      plant_id: ids.plant, business_unit_id: unitId as bigint, warehouse_code: `${PREFIX}-IPW`, warehouse_name: PREFIX, warehouse_type_code: 'IN_PROCESS', management_level_code: 'WAREHOUSE',
    } });
    try {
      // 완제품이면 재공창고가 있어도 위치가 있어야 한다.
      expect(await reasonsOf('MIXED')).toEqual([['WORK_ORDER_LINE_MISSING', 'WORK_ORDER_LOCATION_MISSING']]);

      await prisma.item.update({ where: { item_id: ids.item }, data: { item_type_code: 'SEMI_FINISHED' } });
      expect(await reasonsOf('MIXED')).toEqual([['WORK_ORDER_LINE_MISSING']]);
      expect(await reasonsOf('AUTONOFG')).toEqual([['WORK_ORDER_LOCATION_MISSING']]);
      const plan = await releasePlan(prisma, app.get(NumberingService), Number(ids.mixedNoLocation), 1, { confirmations: undefined, automatic: true });
      expect(plan.row.default_fg_location_id).toBeNull();

      await prisma.warehouse.update({ where: { warehouse_id: inProcess.warehouse_id }, data: { is_active: false } });
      expect(await reasonsOf('MIXED')).toEqual([['WORK_ORDER_LINE_MISSING', 'WORK_ORDER_LOCATION_MISSING']]);
    } finally {
      await prisma.warehouse.update({ where: { warehouse_id: inProcess.warehouse_id }, data: { is_active: false } });
      await prisma.item.update({ where: { item_id: ids.item }, data: { item_type_code: 'FINISHED_GOOD' } });
    }
  });

  it('worklistState 로 거르면 그 판정만 오고, size=1 의 total 이 칩 건수다', async () => {
    const totals: Record<string, number> = {};
    for (const state of ['BEFORE_PLAN', 'ACTION_REQUIRED', 'RELEASE_PENDING', 'RELEASED', 'CANCELLED']) {
      const all = (await list({ worklistState: state }).expect(200)).body as { items: Row[] };
      expect(all.items.every((row) => row.worklistState === state)).toBe(true);
      totals[state] = ((await list({ worklistState: state, size: 1 }).expect(200)).body as { page: { total: number } }).page.total;
      expect(totals[state]).toBe(all.items.length);
    }
    expect(totals).toEqual({ BEFORE_PLAN: 2, ACTION_REQUIRED: 8, RELEASE_PENDING: 2, RELEASED: 1, CANCELLED: 2 });
  });

  it('행이 없는 뒤쪽 페이지도 total 은 그대로다', async () => {
    const body = (await list({ worklistState: 'ACTION_REQUIRED', page: 9 }).expect(200)).body as { items: Row[]; page: { total: number } };
    expect(body).toMatchObject({ items: [], page: { total: 8 } });
  });

  it('autoPlanStatus 와 함께 걸린다 — DONE 중 배포 대기만', async () => {
    const body = (await list({ autoPlanStatus: 'DONE', worklistState: 'RELEASE_PENDING' }).expect(200)).body as { items: Row[] };
    expect(body.items.map((row) => row.productionOrderNo).sort()).toEqual([`${PREFIX}-AUTO`, `${PREFIX}-PARTIAL`]);
  });

  it('계획 시작일 필터가 autoPlanStatus·worklistState 와 함께 걸린다 — 하나는 남고 하나는 빠진다', async () => {
    const numbers = async (query: Record<string, unknown>) =>
      ((await list(query).expect(200)).body as { items: Row[] }).items.map((row) => row.productionOrderNo.replace(`${PREFIX}-`, '')).sort();

    expect(await numbers({ autoPlanStatus: 'DONE', plannedStartDateFrom: '2026-10-15' })).toEqual(['PARTIAL']);
    expect(await numbers({ autoPlanStatus: 'DONE', plannedStartDateTo: '2026-10-15' })).toEqual(['DONE']);
    expect(await numbers({ worklistState: 'RELEASED', plannedStartDateFrom: '2026-10-15' })).toEqual([]);
    expect(await numbers({ worklistState: 'RELEASED', plannedStartDateTo: '2026-10-15' })).toEqual(['DONE']);
  });

  it('칩 값이 아니면 400 이고 고칠 값을 알린다', async () => {
    const response = await list({ worklistState: 'NOPE' }).expect(400);
    expect(JSON.stringify(response.body)).toContain('worklistState');
  });

  async function fixtures(): Promise<void> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-USER`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}-ROLE`, role_name: PREFIX } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-01' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;

    const entity = await prisma.legal_entity.create({ data: {
      legal_entity_code: `${PREFIX}-LE`, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    const unit = await prisma.business_unit.create({ data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: PREFIX } });
    const plant = (code: string) => prisma.plant.create({ data: {
      legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_code: `${PREFIX}-${code}`, plant_name: PREFIX, timezone_code: 'Asia/Ho_Chi_Minh',
    } });
    ids.plant = (await plant('P1')).plant_id;
    const otherPlant = (await plant('P2')).plant_id;
    const uom = await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } });
    const item = await prisma.item.create({ data: { item_code: `${PREFIX}-IT`, item_name: PREFIX, item_type_code: 'FINISHED_GOOD', base_uom_id: uom.uom_id } });
    const process = await prisma.process.create({ data: { plant_id: ids.plant, process_code: `${PREFIX}-PR`, process_name: PREFIX, process_type_code: 'PRODUCTION' } });
    const routing = await prisma.routing.create({ data: { item_id: item.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'ACTIVE' } });
    const operation = await prisma.routing_operation.create({ data: { routing_id: routing.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: PREFIX } });
    const bom = await prisma.bom.create({ data: {
      parent_item_id: item.item_id, bom_code: `${PREFIX}-BOM`, bom_version: 1, status_code: 'ACTIVE',
      effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: uom.uom_id,
    } });
    const line = (await prisma.production_line.create({ data: { plant_id: ids.plant, line_code: `${PREFIX}-L1`, line_name: PREFIX } })).production_line_id;
    ids.item = item.item_id;
    ids.line = line;
    const foreignLine = (await prisma.production_line.create({ data: { plant_id: otherPlant, line_code: `${PREFIX}-L2`, line_name: PREFIX } })).production_line_id;
    const warehouse = await prisma.warehouse.create({ data: {
      plant_id: ids.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-WH`, warehouse_name: PREFIX,
      warehouse_type_code: 'FINISHED', management_level_code: 'LOCATION',
    } });
    const location = (await prisma.location.create({ data: {
      warehouse_id: warehouse.warehouse_id, location_code: `${PREFIX}-LOC`, location_name: PREFIX, location_type_code: 'DEFAULT',
    } })).location_id;

    // 자동 계획이 지금 돌면 확정까지 가는 품목 — 기본 BOM · 확정 Routing · 라인에 속한 기본 매핑 설비.
    const readyItem = await prisma.item.create({ data: { item_code: `${PREFIX}-IT-RR`, item_name: PREFIX, item_type_code: 'FINISHED_GOOD', base_uom_id: uom.uom_id } });
    await prisma.bom.create({ data: {
      parent_item_id: readyItem.item_id, bom_code: `${PREFIX}-BOM-RR`, bom_version: 1, status_code: 'CONFIRMED', is_default: true,
      effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: uom.uom_id,
    } });
    const readyRouting = await prisma.routing.create({ data: { item_id: readyItem.item_id, routing_code: `${PREFIX}-RT-RR`, routing_version: 1, status_code: 'CONFIRMED' } });
    await prisma.routing_operation.create({ data: {
      routing_id: readyRouting.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: PREFIX, equipment_required: true,
    } });
    const equipment = await prisma.equipment.create({ data: {
      plant_id: ids.plant, equipment_code: `${PREFIX}-EQ`, equipment_name: PREFIX, equipment_type_code: 'PRESS', status_code: 'IN_SERVICE', production_line_id: line,
    } });
    await prisma.item_resource_map.create({ data: { plant_id: ids.plant, item_id: readyItem.item_id, equipment_id: equipment.equipment_id, is_default: true } });

    let seq = 0;
    const order = async (
      key: string,
      opts: { status?: string; attempted?: boolean; planned?: number; draft?: boolean; itemId?: bigint; plannedStart?: string; auto?: boolean } = {},
    ) => {
      const row = await prisma.production_order.create({ data: {
        production_order_no: `${PREFIX}-${key}`, business_unit_id: unit.business_unit_id, plant_id: ids.plant, item_id: opts.itemId ?? item.item_id,
        order_qty: 10, uom_id: uom.uom_id, status_code: opts.status ?? 'CONFIRMED',
        auto_plan_attempted_at: opts.attempted === true ? new Date() : null,
        planned_start_date: opts.plannedStart === undefined ? null : new Date(`${opts.plannedStart}T00:00:00.000Z`),
      } });
      if (opts.planned === undefined) return { orderId: row.production_order_id, planId: null };
      const plan = await prisma.production_plan.create({ data: {
        production_order_id: row.production_order_id, plan_no: `${PREFIX}-PP-${key}`, plan_date: new Date('2026-10-28T00:00:00.000Z'),
        planned_qty: opts.planned, uom_id: uom.uom_id, bom_id: bom.bom_id, routing_id: routing.routing_id,
        status_code: opts.draft === true ? 'DRAFT' : 'CONFIRMED', confirmed_at: opts.draft === true ? null : new Date(),
        created_automatically: opts.auto === true,
      } });
      return { orderId: row.production_order_id, planId: plan.production_plan_id };
    };
    const workOrder = async (
      planId: bigint | null,
      opts: { released?: boolean; status?: string; line?: bigint | null; locations?: boolean; fgOnly?: boolean; blocked?: boolean } = {},
    ) => {
      seq += 1;
      const withLocations = opts.locations ?? true;
      const row = await prisma.work_order.create({ data: {
        work_order_no: `${PREFIX}-WO-${seq}`, production_plan_id: planId, routing_operation_id: operation.routing_operation_id,
        // 확정 계획량은 W/O 지시수량으로 센다 — 계획 수량(10)과 같게 둔다.
        item_id: item.item_id, order_qty: 10, uom_id: uom.uom_id,
        status_code: opts.status ?? (opts.released === true ? 'RELEASED' : 'PLANNED'),
        released_at: opts.released === true ? new Date() : null,
        production_line_id: opts.line === undefined ? line : opts.line,
        default_wip_location_id: withLocations && opts.fgOnly !== true ? location : null,
        default_fg_location_id: withLocations ? location : null,
        default_scrap_location_id: withLocations && opts.fgOnly !== true ? location : null,
      } });
      if (opts.released !== true && opts.status === undefined) {
        pending.push({ workOrderId: row.work_order_id, blocked: opts.blocked ?? (opts.line !== undefined || !withLocations) });
      }
      return row.work_order_id;
    };

    await order('BEFORE');
    await order('REVIEW', { attempted: true, planned: 4 });
    await order('DRAFT', { planned: 10, draft: true });
    await order('NOWO', { planned: 10 });
    const partial = await order('PARTIAL', { planned: 10, plannedStart: '2026-11-01' });
    await workOrder(partial.planId, { released: true });
    await workOrder(partial.planId);
    const mixed = await order('MIXED', { planned: 10 });
    await workOrder(mixed.planId);
    ids.mixedLineless = await workOrder(mixed.planId, { line: null });
    ids.mixedNoLocation = await workOrder(mixed.planId, { locations: false });
    const otherPlantLine = await order('OTHERPLANT', { planned: 10 });
    await workOrder(otherPlantLine.planId, { line: foreignLine });
    const done = await order('DONE', { planned: 10, plannedStart: '2026-10-01' });
    await workOrder(done.planId, { released: true });
    // 취소된 W/O 는 배포 전으로 세지 않는다 — 라인·위치가 비어 있어도.
    await workOrder(done.planId, { status: 'CANCELLED', line: null, locations: false });
    const allCancelled = await order('ALLCANCELLED', { planned: 10 });
    await workOrder(allCancelled.planId, { status: 'CANCELLED' });
    await order('CANCEL', { status: 'CANCELLED', planned: 10 });
    await order('RERUN', { attempted: true, itemId: readyItem.item_id });
    // 추적 시스템 연동이 세운 계획 — 라인·WIP·스크랩 없이 배포한다. 완제품 위치가 비면 사람이 세운 계획처럼 막힌다.
    const auto = await order('AUTO', { planned: 10, auto: true });
    await workOrder(auto.planId, { line: null, fgOnly: true, blocked: false });
    const autoNoFg = await order('AUTONOFG', { planned: 10, auto: true });
    await workOrder(autoNoFg.planId, { line: null, locations: false, blocked: true });
    const autoCancelled = await order('AUTOCANCELLED', { planned: 10, auto: true });
    await workOrder(autoCancelled.planId, { status: 'CANCELLED' });
    const autoReplan = await order('AUTOREPLAN', { planned: 10, auto: true });
    await workOrder(autoReplan.planId, { status: 'CANCELLED' });
    await prisma.production_plan.create({ data: {
      production_order_id: autoReplan.orderId, plan_no: `${PREFIX}-PP-AUTOREPLAN-2`, plan_date: new Date('2026-10-28T00:00:00.000Z'),
      planned_qty: 4, uom_id: uom.uom_id, bom_id: bom.bom_id, routing_id: routing.routing_id, status_code: 'CONFIRMED', confirmed_at: new Date(),
    } });
  }

  async function cleanup(): Promise<void> {
    if (!prisma) return;
    await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
    await prisma.production_plan.deleteMany({ where: { plan_no: { startsWith: PREFIX } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: { warehouse: { warehouse_code: { startsWith: PREFIX } } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.item_resource_map.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.item_production_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    const users = await prisma.app_user.findMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
    await prisma.user_role.deleteMany({ where: { app_user_id: { in: users.map((row) => row.app_user_id) } } });
    await prisma.role_permission.deleteMany({ where: { role: { role_code: `${PREFIX}-ROLE` } } });
    await prisma.role.deleteMany({ where: { role_code: `${PREFIX}-ROLE` } });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
  }
});
