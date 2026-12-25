/**
 * 직접 등록 LOT 라벨 목록(P-06-03) — 창고 POP 단말 범위와 거르기(사용자 결정 2026-12-15).
 * 거르기는 LOT 의 «지금» 재고 위치로 한다 — 등록 · LOT · 잔고를 직접 심어 결재 흐름 없이 SQL 만 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'DRLBL';
const LOGIN_ID = 'e2e-drlbl';
const PASSWORD = '직접-등록-라벨-비밀번호';
const ROLE = 'E2E_DRLBL';
const BASE = '/api/inventory/stock-direct-registration-lots';

interface Line { lotNo: string; warehouseCode: string | null; locationCode: string | null; locationAliasName: string | null }
interface ListBody { items: Line[]; page: { total: number }; unprintedCount: number }

describe('직접 등록 LOT 라벨 — 창고 POP · 창고 · 위치 거르기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const ids: Record<string, bigint> = {};
  const tokens: Record<string, string> = {};
  let addLot: (n: number, at: 'c1' | 'b1', lotType: 'PRODUCTION') => Promise<bigint>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await seed();
    cookie = await login();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const list = (query: string, auth: { cookie?: string[]; token?: string } = { cookie }) => {
    const call = request(app.getHttpServer()).get(`${BASE}?plantId=${ids.plant}&${query}`);
    return auth.token === undefined ? call.set('Cookie', auth.cookie ?? []) : call.set('Authorization', `Bearer ${auth.token}`);
  };
  const lotNos = (body: ListBody) => body.items.map((line) => line.lotNo);

  it('창고 · 위치(하위까지) · 품목 · 묶음 번호로 거르고, 건수와 미출력 수도 거른 값이다', async () => {
    const zone = (await list(`locationId=${ids.zone}`).expect(200)).body as ListBody;
    expect(lotNos(zone).sort()).toEqual([`${PREFIX}-L1`, `${PREFIX}-L2`]);
    expect([zone.page.total, zone.unprintedCount]).toEqual([2, 2]);

    const warehouse = (await list(`warehouseId=${ids.whA}`).expect(200)).body as ListBody;
    expect(lotNos(warehouse).sort()).toEqual([`${PREFIX}-L1`, `${PREFIX}-L2`, `${PREFIX}-L3`]);

    const item = (await list(`itemQ=${encodeURIComponent('너트')}`).expect(200)).body as ListBody;
    expect(lotNos(item).sort()).toEqual([`${PREFIX}-L2`, `${PREFIX}-L4`]);

    // 묶음 번호와 한 건 등록의 등록 번호 둘 다 같은 칸으로 찾는다.
    const batch = (await list(`batchNo=${PREFIX}-SDB`).expect(200)).body as ListBody;
    expect(lotNos(batch).sort()).toEqual([`${PREFIX}-L1`, `${PREFIX}-L2`]);
    const single = (await list(`batchNo=${PREFIX}-R3`).expect(200)).body as ListBody;
    expect(lotNos(single)).toEqual([`${PREFIX}-L3`]);
  });

  it('위치순은 위치 코드 → LOT 번호이고 재고가 다 나간 LOT 은 위치 없이 맨 뒤다', async () => {
    const body = (await list('sort=LOCATION').expect(200)).body as ListBody;
    expect(body.items.map((line) => [line.lotNo, line.warehouseCode, line.locationCode, line.locationAliasName])).toEqual([
      [`${PREFIX}-L4`, `${PREFIX}-WB`, `${PREFIX}-B-01`, null],
      [`${PREFIX}-L1`, `${PREFIX}-WA`, `${PREFIX}-Z-C1`, '입구 앞'],
      [`${PREFIX}-L2`, `${PREFIX}-WA`, `${PREFIX}-Z-C2`, null],
      [`${PREFIX}-L3`, `${PREFIX}-WA`, `${PREFIX}-ZZ`, null],
      [`${PREFIX}-L5`, null, null, null],
    ]);
  });

  it('창고 POP 은 공정 플래그 없이도 자기 창고 LOT 만 받고, 다른 창고를 주면 401 이다', async () => {
    const own = (await list('', { token: tokens.popA }).expect(200)).body as ListBody;
    expect(lotNos(own).sort()).toEqual([`${PREFIX}-L1`, `${PREFIX}-L2`, `${PREFIX}-L3`]);
    await list(`warehouseId=${ids.whA}`, { token: tokens.popA }).expect(200);
    await list(`warehouseId=${ids.whB}`, { token: tokens.popA }).expect(401);
    // 창고 없는 POP 은 지금처럼 공장 전체다.
    const line = (await list('', { token: tokens.popLine }).expect(200)).body as ListBody;
    expect(line.page.total).toBe(5);
  });

  it('창고 POP 은 공정 플래그 없이 화면이 열리고, 자기 창고에 재고가 있는 생산 LOT 라벨만 낸다', async () => {
    const screens = async (terminal: string) => (await request(app.getHttpServer())
      .get(`/api/mdm/terminals/${ids[terminal]}/accessible-screens`).set('Authorization', `Bearer ${tokens[terminal]}`)
      .expect(200)).body.screenCodes as string[];
    expect(await screens('popA')).toContain('P-06-03');
    expect(await screens('popLine')).not.toContain('P-06-03');

    const here = await addLot(6, 'c1', 'PRODUCTION');
    const there = await addLot(7, 'b1', 'PRODUCTION');
    const issue = (lotIds: bigint[], token = tokens.popA) => request(app.getHttpServer()).post('/api/app/document-issues')
      .set('Authorization', `Bearer ${token}`).set('X-Worker-No', `${PREFIX}-W`).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: lotIds.map((lotId) => ({ targetTypeCode: 'LOT', targetId: Number(lotId) })) });
    await issue([here]).expect(201);
    // 한 장이라도 다른 창고 LOT 이 섞이면 통째로 막는다.
    await issue([there]).expect(403);
    await issue([here, there]).expect(403);
    // 창고도 라벨 공정도 없는 POP 은 지금처럼 막힌다.
    await issue([here], tokens.popLine).expect(403);
    expect(await prisma.document_issue_log.count({ where: { target_type_code: 'LOT', target_id: { in: [here, there] } } })).toBe(1);
  });

  /** 단말이 작업 창고를 골라 부른 직접 등록 LOT 목록 — 창고를 안 주면 헤더 없이. */
  const listAt = (token: string, warehouse?: bigint | string) => {
    const call = list('', { token });
    return warehouse === undefined ? call : call.set('X-Warehouse-Id', String(warehouse));
  };
  const warehousesOf = (body: ListBody) => [...new Set(body.items.map((line) => line.warehouseCode))];

  it('고른 작업 창고 것만 보인다 — 헤더가 없으면 기본 창고, 같은 토큰으로 바로 바꿔 불러도 섞이지 않는다', async () => {
    expect(warehousesOf((await listAt(tokens.popBoth).expect(200)).body)).toEqual([`${PREFIX}-WB`]);
    const order = [ids.whA, ids.whB, ids.whA, ids.whB];
    const bodies = await Promise.all(order.map(async (warehouse) => (await listAt(tokens.popBoth, warehouse).expect(200)).body as ListBody));
    expect(bodies.map(warehousesOf)).toEqual(['WA', 'WB', 'WA', 'WB'].map((code) => [`${PREFIX}-${code}`]));
    expect(warehousesOf((await listAt(tokens.popBoth).expect(200)).body)).toEqual([`${PREFIX}-WB`]);
  });

  it('⛔ 지정되지 않은 창고를 고르면 403, 번호가 아니면 400 이다 — 기본 창고로 넘기지 않는다', async () => {
    const unassigned = await listAt(tokens.popBoth, ids.whC).set('Accept-Language', 'vi').expect(403);
    expect(unassigned.body.errors).toEqual([{ scope: 'screen', code: 'TERMINAL_WAREHOUSE_NOT_ASSIGNED',
      message: 'Kho này chưa được gán cho máy này. Hãy chọn lại kho làm việc.' }]);
    // 창고가 하나인 단말 · 창고가 없는 단말도 지정된 창고 밖은 못 고른다.
    await listAt(tokens.popA, ids.whB).expect(403);
    await listAt(tokens.popLine, ids.whA).expect(403);
    for (const wrong of ['WH31', '0', '-1', '', `${ids.whA}, ${ids.whB}`]) {
      const rejected = await listAt(tokens.popBoth, wrong).expect(400);
      expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'X-Warehouse-Id', code: 'INVALID' })]);
    }
  });

  it('관리자가 뺀 창고는 바로 다음 요청부터 403 이다 — 단말 정보를 기억하는 30초를 기다리지 않는다', async () => {
    await listAt(tokens.popMoved, ids.whA).expect(200);
    await request(app.getHttpServer()).put(`/api/mdm/terminals/${ids.popMoved}`).set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', '1')
      .send({ plantId: Number(ids.plant), terminalTypeCode: 'POP', statusCode: 'RUNNING', warehouseId: Number(ids.whB), warehouseIds: [Number(ids.whB)] })
      .expect(200);
    await listAt(tokens.popMoved, ids.whA).expect(403);
    await listAt(tokens.popMoved, ids.whB).expect(200);
  });

  it('라벨도 고른 작업 창고에 있는 LOT 만 낸다 — 단말의 기본 창고가 아니다', async () => {
    const inA = await addLot(8, 'c1', 'PRODUCTION');
    const issue = (warehouse?: bigint) => {
      const call = request(app.getHttpServer()).post('/api/app/document-issues').set('Authorization', `Bearer ${tokens.popBoth}`)
        .set('X-Worker-No', `${PREFIX}-W`).set('Idempotency-Key', randomUUID());
      if (warehouse !== undefined) void call.set('X-Warehouse-Id', String(warehouse));
      return call.send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: Number(inA) }] });
    };
    await issue().expect(403);
    await issue(ids.whB).expect(403);
    await issue(ids.whA).expect(201);
  });

  it('관리웹 로그인은 작업 창고 헤더를 무시한다', async () => {
    const plain = (await list('').expect(200)).body as ListBody;
    for (const header of [String(ids.whA), 'WH31']) {
      const body = (await list('').set('X-Warehouse-Id', header).expect(200)).body as ListBody;
      expect(lotNos(body)).toEqual(lotNos(plain));
    }
  });

  async function seed(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '라벨검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '라벨검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '라벨검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    Object.assign(ids, { entity: entity.legal_entity_id, unit: unit.business_unit_id, plant: plant.plant_id });
    const warehouse = (code: string) => prisma.warehouse.create({ data: {
      plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${code}`,
      warehouse_name: code, warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION',
    } });
    const whA = await warehouse('WA');
    const whB = await warehouse('WB');
    const whC = await warehouse('WC');
    const location = (wh: bigint, code: string, parent: bigint | null = null, alias: string | null = null) => prisma.location.create({ data: {
      warehouse_id: wh, location_code: `${PREFIX}-${code}`, location_name: code, location_type_code: 'BIN',
      parent_location_id: parent, alias_name: alias,
    } });
    const zone = await location(whA.warehouse_id, 'Z');
    const c1 = await location(whA.warehouse_id, 'Z-C1', zone.location_id, '입구 앞');
    const c2 = await location(whA.warehouse_id, 'Z-C2', zone.location_id);
    // 위치 코드 차례로는 Z-C2 뒤다 — 위치순 정렬과 «하위까지» 거르기를 함께 본다.
    const zz = await location(whA.warehouse_id, 'ZZ');
    const b1 = await location(whB.warehouse_id, 'B-01');
    Object.assign(ids, { whA: whA.warehouse_id, whB: whB.warehouse_id, whC: whC.warehouse_id, zone: zone.location_id });

    const uom = await prisma.uom.findFirstOrThrow();
    const item = (code: string, name: string) => prisma.item.create({ data: {
      item_code: `${PREFIX}-${code}`, item_name: name, item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id,
      lot_controlled: true, negative_stock_allowed: false,
    } });
    const bolt = await item('BOLT', '볼트');
    const nut = await item('NUT', '너트');
    const batch = await prisma.stock_direct_registration_batch.create({ data: {
      batch_no: `${PREFIX}-SDB-1`, plant_id: plant.plant_id, reason_code: 'OPENING_STOCK', line_count: 2, status_code: 'POSTED', item_type_codes: ['RAW_MATERIAL'], posted_at: new Date(),
    } });

    const lot = async (
      n: number, itemId: bigint, at: { warehouse_id: bigint; location_id: bigint } | null, batchId: bigint | null, lotType = 'MATERIAL',
    ): Promise<bigint> => {
      // 반영된 등록은 LOT 을 가리켜야 하고(ck_stock_direct_registration_posted) LOT 은 등록을 원천으로 가리킨다 — LOT 을 먼저 만들고 원천을 잇는다.
      const created = await prisma.lot.create({ data: {
        lot_no: `${PREFIX}-L${n}`, item_id: itemId, lot_type_code: lotType, plant_id: plant.plant_id, initial_qty: 10,
        uom_id: uom.uom_id, source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: 0, status_code: 'NORMAL',
        // 직접 등록 생산 LOT 은 완료된 채로 난다 — 라벨 자격(실적 반영 또는 완료)을 그대로 통과한다.
        completed_at: lotType === 'PRODUCTION' ? new Date() : null,
      } });
      const registration = await prisma.stock_direct_registration.create({ data: {
        registration_no: `${PREFIX}-R${n}`, plant_id: plant.plant_id, lot_type_code: lotType, item_id: itemId, qty: 10,
        uom_id: uom.uom_id, warehouse_id: whA.warehouse_id, location_id: zz.location_id, reason_code: 'OPENING_STOCK',
        status_code: 'POSTED', posted_at: new Date(Date.UTC(2026, 11, 1, 0, n)), stock_direct_registration_batch_id: batchId,
        lot_id: created.lot_id,
      } });
      await prisma.lot.update({ where: { lot_id: created.lot_id }, data: { source_id: registration.stock_direct_registration_id } });
      if (at === null) return created.lot_id;
      await prisma.inventory_balance.create({ data: {
        legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
        warehouse_id: at.warehouse_id, location_id: at.location_id, item_id: itemId, lot_id: created.lot_id,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 10, uom_id: uom.uom_id,
      } });
      return created.lot_id;
    };
    addLot = (n, at, lotType) => lot(n, bolt.item_id, at === 'c1' ? c1 : b1, null, lotType);
    const batchId = batch.stock_direct_registration_batch_id;
    await lot(1, bolt.item_id, c1, batchId);
    await lot(2, nut.item_id, c2, batchId);
    await lot(3, bolt.item_id, zz, null);
    await lot(4, nut.item_id, b1, null);
    await lot(5, bolt.item_id, null, null);

    const terminal = async (code: string, warehouseId: bigint | null, extra: bigint[] = []) => {
      const row = await prisma.terminal.create({ data: {
        terminal_code: `${PREFIX}-${code}`, plant_id: plant.plant_id, terminal_type_code: 'POP', status_code: 'RUNNING', warehouse_id: warehouseId,
        terminal_extra_warehouse: { create: extra.map((id) => ({ warehouse_id: id })) },
      } });
      ids[code] = row.terminal_id;
      return app.get(JwtService).sign({
        sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plant.plant_id),
      });
    };
    tokens.popA = await terminal('popA', whA.warehouse_id);
    tokens.popLine = await terminal('popLine', null);
    tokens.popBoth = await terminal('popBoth', whB.warehouse_id, [whA.warehouse_id]);
    tokens.popMoved = await terminal('popMoved', whB.warehouse_id, [whA.warehouse_id]);
    await prisma.worker.create({ data: {
      worker_no: `${PREFIX}-W`, worker_name: '라벨작업자', business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED',
    } });

    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '라벨검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '라벨검사' } });
    await prisma.role_permission.createMany({ data: ['P-06-03', 'W-CO-06'].map((code) => ({ role_id: role.role_id, permission_code: code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
  }

  async function login(): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions').set('Idempotency-Key', randomUUID()).send({ loginId: LOGIN_ID, password: PASSWORD }).expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    await prisma.$executeRawUnsafe(`DELETE FROM app.document_issue_log WHERE target_type_code = 'LOT' AND target_id IN (${lots})`);
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.inventory_balance WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.stock_direct_registration WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM trace.lot WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.stock_direct_registration_batch WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
    );
    await prisma.terminal_extra_warehouse.deleteMany({ where: { terminal: { terminal_code: { startsWith: PREFIX } } } });
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%' AND parent_location_id IS NOT NULL`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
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
});
