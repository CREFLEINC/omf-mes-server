/** 사출 필요량 표 (e2e) — 시각 계산 규칙은 `part-flow.spec.ts` 가 보고, 여기는 DB 에서 읽는 값과 조립 순서를 본다(사용자 결정 2026-12-29). */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PartRequirementService } from '../src/planning/part-requirement/part-requirement.service';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = `E2E_PR_${randomUUID().slice(0, 8)}`;
/** 현지 시각 `MM-DD HH:mm`(2027년 · 하노이). */
const at = (text: string): Date => new Date(`2027-${text.replace(' ', 'T')}:00+07:00`);
const show = (iso: string | null): string | null => (iso === null ? null : new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '));

describe('사출 필요량 표 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const id: Record<string, bigint> = {};
  let seq = 0;
  const cookieOf = (userId: bigint) => `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(userId), typ: 'session' })}`;

  interface Made { itemId: bigint; bomId: bigint; routingId: bigint; operationId: bigint }
  const line = async () => {
    seq += 1;
    return (await prisma.production_line.create({ data: { plant_id: id.plant, line_code: `${PREFIX}_L${seq}`, line_name: `L${seq}` } })).production_line_id;
  };
  /** 품목과 확정 Routing · 빈 BOM. 조립은 시간당 100개, 사출(금형)은 시간당 50개. */
  const item = async (kind: 'ASSEMBLY' | 'INJECTION', lotSize: number | null = 200): Promise<Made> => {
    seq += 1;
    const code = `${PREFIX}_I${seq}`;
    const injection = kind === 'INJECTION';
    const { item_id: itemId } = await prisma.item.create({ data: {
      item_code: code, item_name: code, item_type_code: injection ? 'SEMI_FINISHED' : 'FINISHED', base_uom_id: id.uom, default_production_lot_size: injection ? lotSize : null,
    } });
    const { routing_id: routingId } = await prisma.routing.create({ data: { item_id: itemId, routing_code: code, routing_version: 1, status_code: 'CONFIRMED', is_default: true } });
    const { routing_operation_id: operationId } = await prisma.routing_operation.create({ data: {
      routing_id: routingId, operation_seq: 10, process_id: id.process, operation_name: kind, standard_cycle_time_sec: injection ? 72 : 36, mold_required: injection,
    } });
    const { bom_id: bomId } = await prisma.bom.create({ data: {
      parent_item_id: itemId, bom_code: code, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'), base_qty: 1, base_uom_id: id.uom,
    } });
    return { itemId, bomId, routingId, operationId };
  };
  const component = (parent: Made, child: Made, qty = 1) =>
    prisma.bom_component.create({ data: { bom_id: parent.bomId, component_item_id: child.itemId, required_qty: qty, uom_id: id.uom } });
  const plan = async (lineId: bigint, made: Made, day: string, qty: number) => {
    seq += 1;
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}_PO${seq}`, business_unit_id: id.unit, plant_id: id.plant, item_id: made.itemId, order_qty: qty, uom_id: id.uom, status_code: 'RECEIVED',
    } });
    return (await prisma.production_plan.create({ data: {
      production_order_id: order.production_order_id, plan_no: `${PREFIX}_PP${seq}`, plan_date: new Date(day), planned_qty: qty, uom_id: id.uom, bom_id: made.bomId, routing_id: made.routingId,
      planned_line_id: lineId, planned_shift_id: id.day, line_sequence_no: seq, status_code: 'CONFIRMED',
    } })).production_plan_id;
  };
  const workOrder = async (made: Made, planId: bigint | null, qty: number, extra: object = {}) => {
    seq += 1;
    return (await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}_WO${seq}`, production_plan_id: planId, routing_operation_id: made.operationId, item_id: made.itemId, order_qty: qty, uom_id: id.uom, status_code: 'IN_PROGRESS', ...extra,
    } })).work_order_id;
  };
  const lot = async (made: Made, qty: number) => {
    seq += 1;
    return (await prisma.lot.create({ data: {
      lot_no: `${PREFIX}_LOT${seq}`, item_id: made.itemId, lot_type_code: 'PRODUCTION', plant_id: id.plant, initial_qty: qty, uom_id: id.uom, source_type_code: 'WORK_ORDER', source_id: 1n, status_code: 'NORMAL',
    } })).lot_id;
  };
  const stock = async (made: Made, qty: number, warehouse: 'inProcess' | 'product') => {
    await prisma.inventory_balance.create({ data: {
      legal_entity_id: id.legal, business_unit_id: id.unit, plant_id: id.plant, warehouse_id: id[warehouse], location_id: id[`${warehouse}Location`], item_id: made.itemId, lot_id: await lot(made, qty),
      quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: qty, uom_id: id.uom,
    } });
  };
  const read = async (lineId: bigint, now = '02-28 12:00', day = '2027-03-01') =>
    (await app.get(PartRequirementService).read({ plantId: Number(id.plant), plannedLineId: Number(lineId), planDateFrom: day, planDateTo: day }, Number(id.user), at(now))).items;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    id.legal = base.legal_entity_id;
    id.unit = base.business_unit_id as bigint;
    id.plant = (await prisma.plant.create({ data: {
      plant_code: `${PREFIX}_P`, plant_name: 'P', legal_entity_id: id.legal, business_unit_id: id.unit, timezone_code: 'Asia/Ho_Chi_Minh',
    } })).plant_id;
    id.uom = (await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } })).uom_id;
    const time = (text: string) => new Date(`1970-01-01T${text}:00Z`);
    id.day = (await prisma.shift.create({ data: { plant_id: id.plant, shift_code: `${PREFIX}_D`, shift_name: '주간', start_time: time('06:00'), end_time: time('18:00') } })).shift_id;
    await prisma.shift.create({ data: { plant_id: id.plant, shift_code: `${PREFIX}_N`, shift_name: '야간', start_time: time('18:00'), end_time: time('06:00'), crosses_midnight: true } });
    id.process = (await prisma.process.create({ data: { plant_id: id.plant, process_code: `${PREFIX}_P`, process_name: 'P', process_type_code: 'MACHINING' } })).process_id;
    id.other = (await prisma.plant.create({ data: {
      plant_code: `${PREFIX}_Q`, plant_name: 'Q', legal_entity_id: id.legal, business_unit_id: id.unit, timezone_code: 'Asia/Ho_Chi_Minh',
    } })).plant_id;
    id.otherProcess = (await prisma.process.create({ data: { plant_id: id.other, process_code: `${PREFIX}_P`, process_name: 'P', process_type_code: 'MACHINING' } })).process_id;
    for (const [name, type] of [['inProcess', 'IN_PROCESS'], ['product', 'PRODUCT']] as const) {
      id[name] = (await prisma.warehouse.create({ data: {
        plant_id: id.plant, business_unit_id: id.unit, warehouse_code: `${PREFIX}_${type}`, warehouse_name: type, warehouse_type_code: type, management_level_code: 'LOCATION',
      } })).warehouse_id;
      id[`${name}Location`] = (await prisma.location.findFirstOrThrow({ where: { warehouse_id: id[name] } })).location_id;
    }
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_ROLE`, role_name: PREFIX } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-02' } });
    for (const name of ['user', 'scoped']) {
      id[name] = (await prisma.app_user.create({ data: { login_id: `${PREFIX}_${name}`, user_name: name, status_code: 'EMPLOYED' } })).app_user_id;
      await prisma.user_role.create({ data: { app_user_id: id[name], role_id: role.role_id } });
    }
    await prisma.user_data_scope.create({ data: { app_user_id: id.scoped, plant_id: id.other } });
    id.worker = (await prisma.worker.create({ data: { worker_no: `${PREFIX}_W`, worker_name: 'W', business_unit_id: id.unit, plant_id: id.plant, status_code: 'ACTIVE' } })).worker_id;
  }, 120_000);

  afterAll(async () => {
    try {
      const mine = { startsWith: PREFIX };
      const works = { work_order: { work_order_no: mine } };
      await prisma.work_order_close_adjustment.deleteMany({ where: works });
      await prisma.production_result.deleteMany({ where: works });
      await prisma.inventory_balance.deleteMany({ where: { plant_id: id.plant } });
      await prisma.lot.deleteMany({ where: { plant_id: id.plant } });
      await prisma.work_order.deleteMany({ where: { work_order_no: mine } });
      await prisma.production_plan.deleteMany({ where: { plan_no: mine } });
      await prisma.production_order.deleteMany({ where: { production_order_no: mine } });
      await prisma.bom_component.deleteMany({ where: { bom: { bom_code: mine } } });
      await prisma.bom.deleteMany({ where: { bom_code: mine } });
      await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: mine } } });
      await prisma.routing.deleteMany({ where: { routing_code: mine } });
      await prisma.item.deleteMany({ where: { item_code: mine } });
      await prisma.process.deleteMany({ where: { process_code: mine } });
      await prisma.shift.deleteMany({ where: { plant_id: id.plant } });
      await prisma.production_line.deleteMany({ where: { plant_id: id.plant } });
      await prisma.location.deleteMany({ where: { warehouse_id: { in: [id.inProcess, id.product] } } });
      await prisma.warehouse.deleteMany({ where: { plant_id: id.plant } });
      await prisma.worker.deleteMany({ where: { worker_no: mine } });
      await prisma.user_data_scope.deleteMany({ where: { app_user: { login_id: mine } } });
      await prisma.user_role.deleteMany({ where: { app_user: { login_id: mine } } });
      await prisma.role_permission.deleteMany({ where: { role: { role_code: mine } } });
      await prisma.role.deleteMany({ where: { role_code: mine } });
      await prisma.app_user.deleteMany({ where: { login_id: mine } });
      await prisma.plant.deleteMany({ where: { plant_code: mine } });
    } finally {
      await app.close();
    }
  });

  it('사출이 조립보다 느리면 끊기지 않는 시작까지 기다릴 시간과, 그동안 만들 수 있는 다음 모델을 낸다', async () => {
    const [assembly, injection, otherAssembly] = [await line(), await line(), await line()];
    const [a, b, part] = [await item('ASSEMBLY'), await item('ASSEMBLY'), await item('INJECTION')];
    await component(a, part);
    // B 의 부품은 다른 공장에서 만든다 — 사내 생산 부품으로 세지 않는다.
    const elsewhere = await item('INJECTION');
    await prisma.routing_operation.update({ where: { routing_operation_id: elsewhere.operationId }, data: { process_id: id.otherProcess } });
    await component(b, elsewhere);
    const first = await plan(assembly, a, '2027-03-01', 1000);
    const second = await plan(assembly, b, '2027-03-01', 100);
    const made = await plan(injection, part, '2027-03-01', 1000);
    // 다른 라인과 물은 기간 밖의 계획 — 응답에도 바꿀 계획에도 나오지 않는다.
    const c = await item('ASSEMBLY');
    await component(c, await item('INJECTION'));
    await plan(otherAssembly, c, '2027-03-01', 100);
    await plan(otherAssembly, b, '2027-03-01', 100);
    await plan(assembly, c, '2027-03-02', 100);

    // 사출은 준비 2시간 뒤 08:00 부터 LOT 200개를 4시간마다 낸다(12·16·20·24·04시). 조립은 LOT 하나를 2시간에 쓴다.
    const items = await read(assembly);
    expect(items.map((row) => row.productionPlanId)).toEqual([Number(first)]);
    expect(items[0]).toMatchObject({ statusCode: 'LATE', waitMinutes: 840, swapPlanIds: [Number(second)] });
    expect([show(items[0].expectedStartAt), show(items[0].earliestStartAt)]).toEqual(['03-01 06:00', '03-01 20:00']);
    expect(items[0].parts[0]).toMatchObject({ itemId: Number(part.itemId), requiredQty: 1000, stockQty: 0, shortageQty: 0, latestStarts: [] });
    const [supply] = items[0].parts[0].supplies;
    expect([supply.productionPlanId, supply.qty, show(supply.firstLotAt), show(supply.latestStartAt)]).toEqual([Number(made), 1000, '03-01 12:00', '02-28 18:00']);
  });

  it('만들 계획이 없으면 모자란 양과 사출기 대수마다 늦어도 준비를 시작할 시각을 낸다', async () => {
    const assembly = await line();
    const [a, part] = [await item('ASSEMBLY'), await item('INJECTION')];
    await component(a, part);
    await plan(assembly, a, '2027-03-01', 1000);
    const [row] = await read(assembly);
    expect([row.statusCode, row.earliestStartAt, row.parts[0].shortageQty, show(row.parts[0].neededAt)]).toEqual(['SHORT', null, 1000, '03-01 06:00']);
    expect(row.parts[0].latestStarts.map((start) => [start.lineCount, show(start.startAt)])).toEqual([[1, '02-28 16:00'], [2, '03-01 00:00']]);
  });

  it('재공 재고는 먼저 시작하는 조립부터 나눠 갖고, 완제품 창고의 재고는 세지 않는다', async () => {
    const [early, late] = [await line(), await line()];
    const [a, b, part] = [await item('ASSEMBLY'), await item('ASSEMBLY'), await item('INJECTION')];
    await component(a, part, 2);
    await component(b, part);
    await stock(part, 300, 'inProcess');
    await stock(part, 500, 'product');
    await plan(late, b, '2027-03-02', 200);
    await plan(early, a, '2027-03-01', 100);
    const [first] = await read(early);
    const [second] = await read(late, '02-28 12:00', '2027-03-02');
    expect([first.statusCode, first.parts[0].requiredQty, first.parts[0].stockQty, first.parts[0].neededAt]).toEqual(['READY', 200, 200, null]);
    expect([second.statusCode, second.parts[0].stockQty, second.parts[0].shortageQty, show(second.parts[0].neededAt)]).toEqual(['SHORT', 100, 100, '03-02 07:00']);
  });

  it('그 W/O 가 이미 가진 부품은 실적으로 쓴 만큼 빼고 재고로 센다', async () => {
    const assembly = await line();
    const [a, part] = [await item('ASSEMBLY'), await item('INJECTION')];
    await component(a, part);
    const order = await workOrder(a, await plan(assembly, a, '2027-03-01', 1000), 1000);
    await prisma.work_order_close_adjustment.create({ data: {
      work_order_id: await workOrder(a, null, 1), to_work_order_id: order, kind_code: 'TRANSFER', item_id: part.itemId, lot_id: await lot(part, 300), qty: 300, uom_id: id.uom, worker_id: id.worker, terminal_kind_code: 'POP',
    } });
    seq += 1;
    await prisma.production_result.create({ data: {
      production_result_no: `${PREFIX}_R${seq}`, work_order_id: order, result_sequence: 1, uom_id: id.uom, good_qty: 100, defect_qty: 20, result_source_code: 'MANUAL',
      occurred_at: at('03-01 07:00'), worker_id: id.worker, status_code: 'CONFIRMED', idempotency_key: `${PREFIX}_R${seq}`,
    } });
    const [row] = await read(assembly, '03-01 07:00');
    // 받은 300 − 쓴 120(양품 100 + 불량 20) = 180. 남은 900개를 지금부터 시간당 100개 만들어 1시간 48분 뒤 떨어진다.
    expect([row.remainingQty, row.parts[0].requiredQty, row.parts[0].stockQty, row.parts[0].shortageQty, show(row.parts[0].neededAt)]).toEqual([900, 900, 180, 720, '03-01 08:48']);
  });

  it('LOT 크기는 배포한 W/O · 품목 기본값 · 마지막 배포 순으로 찾고, 없으면 시각 없이 까닭을 알린다', async () => {
    const [assembly, injection] = [await line(), await line()];
    const [a, part] = [await item('ASSEMBLY'), await item('INJECTION', null)];
    await component(a, part);
    await plan(assembly, a, '2027-03-01', 400);
    const made = await plan(injection, part, '2027-03-01', 400);
    const see = async () => {
      const [row] = await read(assembly);
      return [row.statusCode, row.parts[0].unknownReasonCode, row.parts[0].lotSize, show(row.parts[0].supplies[0].firstLotAt)];
    };
    expect(await see()).toEqual(['UNKNOWN', 'LOT_SIZE_MISSING', null, null]);
    await workOrder(part, null, 100, { lot_size: 100 });
    expect(await see()).toEqual(['LATE', null, 100, '03-01 10:00']);
    await prisma.item.update({ where: { item_id: part.itemId }, data: { default_production_lot_size: 200 } });
    expect(await see()).toEqual(['LATE', null, 200, '03-01 12:00']);
    await workOrder(part, made, 400, { status_code: 'WAITING', lot_size: 50 });
    expect(await see()).toEqual(['LATE', null, 200, '03-01 09:00']);
  });

  it('응답이 계약 모양이고, 기간이 거꾸로면 400, 범위 밖 공장은 403 이다', async () => {
    const [assembly, injection] = [await line(), await line()];
    const [a, part] = [await item('ASSEMBLY'), await item('INJECTION')];
    await component(a, part);
    await plan(assembly, a, '2027-03-01', 600);
    await plan(injection, part, '2027-03-01', 400);
    const get = (query: object = {}, user = id.user) => request(app.getHttpServer()).get('/api/planning/part-requirements').set('Cookie', cookieOf(user))
      .query({ plantId: Number(id.plant), planDateFrom: '2027-03-01', planDateTo: '2027-03-31', ...query });
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const f of ['int64', 'int32', 'double', 'float']) ajv.addFormat(f, true);
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8')) as object;
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    const valid = ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/components/schemas/PartRequirementResponse' });
    const { body } = await get().expect(200);
    expect(valid(body)).toBe(true);
    const parts = (body.items as { parts: { supplies: unknown[]; latestStarts: unknown[] }[] }[]).flatMap((row) => row.parts);
    expect(parts.some((row) => row.supplies.length > 0 && row.latestStarts.length > 0)).toBe(true);
    expect((await get({ planDateTo: '2027-02-28' }).expect(400)).body.errors[0]).toMatchObject({ field: 'planDateTo', code: 'RANGE' });
    expect((await get({}, id.scoped).expect(403)).body.errors[0].code).toBe('PERMISSION_DENIED');
  });
});
