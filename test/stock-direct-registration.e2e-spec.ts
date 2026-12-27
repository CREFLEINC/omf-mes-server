/**
 * 재고 직접 등록(omf-all-around#376) — 실제 DB 에서 상신 → 결재 → 반영까지 한 번에 돈다(PR #1225 리뷰).
 * 단위 검사는 Prisma 를 목으로 바꿔 «DB 제약»(`ck_lot_package` 등)과 «한 트랜잭션 반영»을 못 본다 — 그 두 가지가 이 스위트의 몫이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { IF_WO_CLOSE } from '../src/core/outbox';
import { linkMessageKey } from '../src/inventory/direct-registration/stock-direct-registration-rules';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { seedRoute } from './approval-request.fixture';
import { failedDayBundle } from './support/failed-day-bundle';

const LOGIN_ID = 'e2e-sdr-probe';
const APPROVER_ID = 'e2e-sdr-approver';
const PASSWORD = '직접-등록-비밀번호';
const PREFIX = 'SDRE2E';
const ROLE = 'E2E_SDR';
const APPROVER_ROLE = 'E2E_SDR_APPROVER';
const PERMISSIONS = ['W-01-17'];
const APPROVER_PERMISSIONS = ['W-CO-09'];
const APPROVAL_TYPE = 'STOCK_DIRECT_REGISTRATION';

describe('재고 직접 등록 — 상신 · 결재 · 반영 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let approverCookie: string[];
  let approverUserId: bigint;
  const routeIds: bigint[] = [];

  let warehouseId: number;
  let locationId: number;
  let productionWarehouseId: number;
  let productionLocationId: number;
  let itemId: number;
  let packageUomId: number;
  let plantId: bigint;
  let businessUnitId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    await makeMasters();
    await makeUsers();
    // 결재선은 `prisma/seed.ts` 에 0건이라 공통본으로 한 벌 심는다 — 이 상신은 사업부를 싣지 않아 공통본을 고른다.
    routeIds.push(await seedRoute(prisma, APPROVAL_TYPE, [approverUserId]));
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 자재 등록을 승인하면 같은 트랜잭션에서 LOT · 재고가 생긴다 — 포장 칸이 DB 제약(ck_lot_package)을 통과한다', async () => {
    const created = await register({ quantity: 10, packageUomId, packageCount: 4, qtyPerPackage: 2.5 }).expect(201);
    expect(created.body).toMatchObject({ statusCode: 'REGISTERED', lotId: null });

    await decide(created.body.approvalRequestId, 'approve');

    const posted = await detail(created.body.stockDirectRegistrationId);
    expect(posted).toMatchObject({ statusCode: 'POSTED', locationCode: `${PREFIX}-LOC`, locationAliasName: '직접등록A열' });
    expect(posted.lotNo).toEqual(expect.any(String));
    // 생산창고가 아니면 포장을 넣어도 LOT 하나다.
    expect(posted).toMatchObject({ lotCount: 1, lots: [{ lotId: posted.lotId, lotNo: posted.lotNo }] });

    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(posted.lotId) } });
    expect(lot.initial_qty.toNumber()).toBe(10);
    expect(lot.package_count).toBe(4);
    expect(lot.qty_per_package?.toNumber()).toBe(2.5);
    expect(lot.source_type_code).toBe(APPROVAL_TYPE);

    const balance = await prisma.inventory_balance.findMany({ where: { lot_id: lot.lot_id } });
    expect(balance).toHaveLength(1);
    expect(balance[0]).toMatchObject({ warehouse_id: BigInt(warehouseId), location_id: BigInt(locationId) });
    expect(balance[0].on_hand_qty.toNumber()).toBe(10);
  });

  it('생산창고 자재 등록은 포장 수만큼 LOT 을 만들 것으로 보이고(lotCount), 포장 수가 200 을 넘으면 400 packageCount RANGE', async () => {
    const place = { warehouseId: productionWarehouseId, locationId: productionLocationId };
    const created = await register({ ...place, quantity: 1000, packageUomId, packageCount: 40, qtyPerPackage: 25 }).expect(201);
    expect(created.body).toMatchObject({ statusCode: 'REGISTERED', lotCount: 40, lots: [] });
    const unpacked = await register({ ...place, quantity: 1000 }).expect(201);
    expect(unpacked.body.lotCount).toBe(1);

    const refused = await register({ ...place, quantity: 201, packageUomId, packageCount: 201, qtyPerPackage: 1 }).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'packageCount', code: 'RANGE' })]);
    // 다른 창고는 LOT 하나라 포장 수 상한이 없다.
    await register({ quantity: 201, packageUomId, packageCount: 201, qtyPerPackage: 1 }).expect(201);
  });

  it('⭐ 생산창고 자재 등록을 승인하면 봉지마다 LOT 이다 — 25 × 4 LOT · 재고 합 100 · 원장 거래 하나에 LOT 마다 한 줄 · 검사 생략 4건', async () => {
    const created = await register({
      warehouseId: productionWarehouseId, locationId: productionLocationId, quantity: 100, packageUomId, packageCount: 4, qtyPerPackage: 25,
    }).expect(201);
    await decide(created.body.approvalRequestId, 'approve');

    const posted = await detail(created.body.stockDirectRegistrationId);
    expect(posted).toMatchObject({ statusCode: 'POSTED', lotCount: 4 });
    expect(posted.lots).toHaveLength(4);
    expect(posted.lots[0]).toEqual({ lotId: posted.lotId, lotNo: posted.lotNo });
    const lotIds = posted.lots.map((lot) => BigInt(lot.lotId));
    const lots = await prisma.lot.findMany({ where: { lot_id: { in: lotIds } }, orderBy: { lot_id: 'asc' } });
    expect(lots.map((lot) => [lot.initial_qty.toNumber(), lot.package_count, lot.qty_per_package?.toNumber(), lot.parent_lot_id]))
      .toEqual(Array.from({ length: 4 }, () => [25, 1, 25, null]));
    expect(new Set(lots.map((lot) => lot.lot_no)).size).toBe(4);

    const balances = await prisma.inventory_balance.findMany({ where: { lot_id: { in: lotIds } } });
    expect(balances.map((balance) => [Number(balance.location_id), balance.on_hand_qty.toNumber()]))
      .toEqual(Array.from({ length: 4 }, () => [productionLocationId, 25]));
    const ledger = await prisma.inventory_transaction.findMany({
      where: { source_document_type_code: APPROVAL_TYPE, source_document_id: BigInt(created.body.stockDirectRegistrationId) },
      include: { inventory_transaction_line: true },
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0].inventory_transaction_line.map((line) => line.lot_id).sort()).toEqual([...lotIds].sort());

    const row = await prisma.stock_direct_registration.findUniqueOrThrow({ where: { stock_direct_registration_id: BigInt(created.body.stockDirectRegistrationId) } });
    const skipped = await prisma.inspection_request.findMany({ where: { lot_id: { in: lotIds } }, orderBy: { lot_id: 'asc' } });
    const no = row.inspection_request_no as string;
    expect(skipped.map((inspection) => [inspection.inspection_request_no, inspection.status_code, Number(inspection.target_qty)]))
      .toEqual([[no, 'SKIPPED', 25], [`${no}-2`, 'SKIPPED', 25], [`${no}-3`, 'SKIPPED', 25], [`${no}-4`, 'SKIPPED', 25]]);
  });

  it('포장 수로 나누어떨어지지 않는 수량(10 ÷ 3)은 상신 때 400 이다 — 받아 두면 승인이 DB 제약에 매번 막힌다', async () => {
    const rejected = await register({ quantity: 10, packageUomId, packageCount: 3, qtyPerPackage: 3.333333 }).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'qtyPerPackage', code: 'INVALID' });
  });

  it('반려하면 LOT · 재고 없이 반려로 남고, 고쳐 재상신한 뒤 승인하면 고친 수량으로 반영된다', async () => {
    const created = await register({ quantity: 7 }).expect(201);
    await decide(created.body.approvalRequestId, 'reject', { comment: '수량 확인' });

    const rejected = await detail(created.body.stockDirectRegistrationId);
    // 반려는 결재 상태에 남고 등록은 «등록»인 채다 — 고쳐 재상신할 수 있는 상태다.
    expect(rejected).toMatchObject({ statusCode: 'REGISTERED', approvalStatusCode: 'REJECTED', lotId: null });

    const current = await request(app.getHttpServer())
      .get(`/api/inventory/stock-direct-registrations/${created.body.stockDirectRegistrationId}`)
      .set('Cookie', cookie)
      .expect(200);
    const resubmitted = await request(app.getHttpServer())
      .put(`/api/inventory/stock-direct-registrations/${created.body.stockDirectRegistrationId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', current.headers.etag as string)
      .send(body({ quantity: 8 }))
      .expect(200);
    expect(resubmitted.body).toMatchObject({ statusCode: 'REGISTERED', quantity: 8 });

    await decide(resubmitted.body.approvalRequestId, 'approve');
    const posted = await detail(created.body.stockDirectRegistrationId);
    expect(posted.statusCode).toBe('POSTED');
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(posted.lotId) } });
    expect(lot.initial_qty.toNumber()).toBe(8);
  });

  it('S-4 [작업지시 연결] 후보 — 연결 규칙(ERP W/O · 같은 공장 · 품목 · 단위 · 취소 아님 · 공정번호)으로 거르고, 연결할 수 없는 등록은 빈 목록 · 없는 등록은 404', async () => {
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: BigInt(itemId) } });
    const otherUom = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: item.base_uom_id } } });
    const order = async (key: string, over: Record<string, unknown> = {}) => Number((await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}-WO-${key}`, business_unit_id: businessUnitId, plant_id: plantId, item_id: item.item_id,
      order_qty: 10, uom_id: item.base_uom_id, status_code: 'RECEIVED', erp_order_no: `${PREFIX}-ERP-${key}`, erp_operation_no: '10', ...over,
    } })).production_order_id);
    const linkable = await order('OK');
    await order('NOERP', { erp_order_no: null });
    await order('CANCEL', { status_code: 'CANCELLED' });
    await order('NOOPR', { erp_operation_no: null });
    await order('BLANKOPR', { erp_operation_no: '' });
    await order('UOM', { uom_id: otherUom.uom_id });

    const registration = await prisma.stock_direct_registration.create({ data: {
      registration_no: `${PREFIX}-SDR-LINK`, plant_id: plantId, lot_type_code: 'PRODUCTION', item_id: item.item_id, qty: 5, uom_id: item.base_uom_id,
      warehouse_id: BigInt(warehouseId), location_id: BigInt(locationId), reason_code: 'OPENING_STOCK', status_code: 'REGISTERED',
    } });
    const candidates = async (id: bigint | number) => {
      const response = await request(app.getHttpServer()).get('/api/planning/production-orders')
        .query({ stockDirectRegistrationLinkFor: Number(id), size: 200 }).set('Cookie', cookie).expect(200);
      return (response.body.items as { productionOrderId: number }[]).map((row) => row.productionOrderId);
    };
    // 반영 전에는 잇지 못한다.
    expect(await candidates(registration.stock_direct_registration_id)).toEqual([]);

    const lot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-LOT-LINK`, item_id: item.item_id, lot_type_code: 'PRODUCTION', plant_id: plantId, initial_qty: 5, uom_id: item.base_uom_id,
      source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: registration.stock_direct_registration_id, status_code: 'NORMAL',
    } });
    await prisma.stock_direct_registration.update({
      where: { stock_direct_registration_id: registration.stock_direct_registration_id },
      data: { status_code: 'POSTED', lot_id: lot.lot_id, posted_at: new Date() },
    });
    expect(await candidates(registration.stock_direct_registration_id)).toEqual([linkable]);

    await prisma.stock_direct_registration.update({
      where: { stock_direct_registration_id: registration.stock_direct_registration_id },
      data: { production_order_id: BigInt(linkable), linked_at: new Date() },
    });
    expect(await candidates(registration.stock_direct_registration_id)).toEqual([]);

    // 이은 생산입고는 하루 묶음으로 나간다 — ERP 가 묶음을 거절하면 이 등록도 실패로 보인다(사용자 결정 2026-12-25).
    const { integration_message_id: messageId } = await prisma.integration_message.create({ data: {
      message_key: linkMessageKey(IF_WO_CLOSE, registration.registration_no), interface_code: IF_WO_CLOSE, direction_code: 'OUTBOUND',
      target_type_code: 'STOCK_DIRECT_REGISTRATION', target_id: registration.stock_direct_registration_id, payload: {}, status_code: 'PENDING',
    } });
    expect((await detail(Number(registration.stock_direct_registration_id))).erpMessageStatusCode).toBe('PENDING');
    const removeBundle = await failedDayBundle(prisma, messageId, 'W/O 가 닫혔다');
    const refused = await detail(Number(registration.stock_direct_registration_id));
    await removeBundle();
    await prisma.integration_message.delete({ where: { integration_message_id: messageId } });
    expect(refused.erpMessageStatusCode).toBe('FAILED');

    await request(app.getHttpServer()).get('/api/planning/production-orders')
      .query({ stockDirectRegistrationLinkFor: 999_999_999 }).set('Cookie', cookie).expect(404);
  });

  it('#495 S-1 처리 이력은 품목 유형(쉼표로 여러 값)으로 걸러지고 상태 칩도 같은 범위로 센다', async () => {
    const raw = await prisma.item.findUniqueOrThrow({ where: { item_id: BigInt(itemId) } });
    const finished = await prisma.item.create({ data: {
      item_code: `${PREFIX}-FG`, item_name: '직접등록검사제품', item_type_code: 'FINISHED', base_uom_id: raw.base_uom_id,
      lot_controlled: true, negative_stock_allowed: false,
    } });
    await register({ quantity: 1 }).expect(201);
    const product = { lotTypeCode: 'PRODUCTION', itemId: Number(finished.item_id), quantity: 1 };
    await register(product).expect(201);
    await register(product).expect(201);
    const list = async (itemTypeCode: string): Promise<{ items: { itemId: number }[]; statusCounts: Record<string, number> }> =>
      (await request(app.getHttpServer()).get('/api/inventory/stock-direct-registrations')
        .query({ plantId: Number(plantId), itemTypeCode, size: 200 }).set('Cookie', cookie).expect(200)).body;

    const products = await list('FINISHED,MERCHANDISE');
    expect(products.items.map((row) => row.itemId)).toEqual([Number(finished.item_id), Number(finished.item_id)]);
    expect(products.statusCounts).toEqual({ PENDING: 2, REJECTED: 0, POSTED: 0 });

    // 앞 시험들의 자재 등록도 같은 공장에 있다 — 제품 품목이 하나도 섞이지 않는지만 본다.
    const materials = await list('RAW_MATERIAL,SUBSIDIARY_MATERIAL,SEMI_FINISHED');
    expect(materials.items.length).toBeGreaterThan(0);
    expect(new Set(materials.items.map((row) => row.itemId))).toEqual(new Set([Number(raw.item_id)]));
  });

  // 앞 시험(S-1)이 자재 범위에 원자재만 있다고 보므로 반제품 등록은 그 뒤에 둔다.
  it('자재 LOT 으로 반제품 품목을 등록·반영하면 자재 LOT 이 생긴다', async () => {
    const raw = await prisma.item.findUniqueOrThrow({ where: { item_id: BigInt(itemId) } });
    const semi = await prisma.item.create({ data: {
      item_code: `${PREFIX}-SEMI`, item_name: '직접등록검사반제품', item_type_code: 'SEMI_FINISHED', base_uom_id: raw.base_uom_id,
      lot_controlled: true, negative_stock_allowed: false,
    } });
    const created = await register({ itemId: Number(semi.item_id), quantity: 10, packageUomId, packageCount: 4, qtyPerPackage: 2.5 })
      .expect(201);
    await decide(created.body.approvalRequestId, 'approve');

    const posted = await detail(created.body.stockDirectRegistrationId);
    expect(posted.statusCode).toBe('POSTED');
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(posted.lotId) } });
    expect([lot.item_id, lot.lot_type_code, lot.package_count, lot.completed_at]).toEqual([semi.item_id, 'MATERIAL', 4, null]);
    const skipped = await prisma.inspection_request.findMany({ where: { lot_id: lot.lot_id } });
    expect(skipped.map((inspection) => inspection.inspection_type_code)).toEqual(['IQC']);
  });

  it('⭐ 저장이 실패하면 등록과 결재 요청이 남지 않고, 같은 키로 다시 보내면 한 번만 등록한다', async () => {
    const key = randomUUID();

    await expectOnceAfterFailure(prisma, () => register({ quantity: 10 }, key), 201);
  });

  function body(over: Record<string, unknown>): Record<string, unknown> {
    return { lotTypeCode: 'MATERIAL', itemId, warehouseId, locationId, quantity: 1, reasonCode: 'OPENING_STOCK', ...over };
  }

  function register(over: Record<string, unknown>, key = randomUUID()): request.Test {
    return request(app.getHttpServer())
      .post('/api/inventory/stock-direct-registrations')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body(over));
  }

  async function detail(
    id: number,
  ): Promise<{ statusCode: string; approvalStatusCode: string | null; lotId: number; lotNo: string | null; lotCount: number; erpMessageStatusCode: string | null; lots: { lotId: number; lotNo: string }[] }> {
    const response = await request(app.getHttpServer())
      .get(`/api/inventory/stock-direct-registrations/${id}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body;
  }

  async function decide(approvalRequestId: number, action: 'approve' | 'reject', payload: object = {}): Promise<void> {
    const current = await request(app.getHttpServer())
      .get(`/api/app/approval-requests/${approvalRequestId}`)
      .set('Cookie', approverCookie)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/app/approval-requests/${approvalRequestId}:${action}`)
      .set('Cookie', approverCookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', current.headers.etag as string)
      .send(payload)
      .expect(200);
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '직접등록검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '직접등록검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '직접등록검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '직접등록검사창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    const location = await prisma.location.create({
      data: { warehouse_id: warehouse.warehouse_id, location_code: `${PREFIX}-LOC`, location_name: '직접등록검사위치', alias_name: '직접등록A열', location_type_code: 'BIN' },
    });
    const production = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-PWH`,
        warehouse_name: '직접등록검사생산창고', warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION',
      },
    });
    const productionLocation = await prisma.location.create({
      data: { warehouse_id: production.warehouse_id, location_code: `${PREFIX}-PLOC`, location_name: '직접등록검사생산위치', location_type_code: 'BIN' },
    });
    productionWarehouseId = Number(production.warehouse_id);
    productionLocationId = Number(productionLocation.location_id);
    plantId = plant.plant_id;
    businessUnitId = unit.business_unit_id;
    warehouseId = Number(warehouse.warehouse_id);
    locationId = Number(location.location_id);

    const uom = await prisma.uom.findFirstOrThrow();
    packageUomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-IT`,
        item_name: '직접등록검사품목',
        item_type_code: 'RAW_MATERIAL',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
        negative_stock_allowed: false,
      },
    });
    itemId = Number(item.item_id);
  }

  async function makeUsers(): Promise<void> {
    const makeUser = async (loginId: string, name: string, roleCode: string, permissions: string[]): Promise<bigint> => {
      const user = await prisma.app_user.create({ data: { login_id: loginId, user_name: name, status_code: 'EMPLOYED' } });
      await prisma.user_credential.create({
        data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
      });
      const role = await prisma.role.create({ data: { role_code: roleCode, role_name: name } });
      await prisma.role_permission.createMany({
        data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })),
      });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      return user.app_user_id;
    };
    await makeUser(LOGIN_ID, '직접등록상신', ROLE, PERMISSIONS);
    // 결재는 «단계의 주인»이라야 통한다 — 상신자와 다른 계정이 필요하다.
    approverUserId = await makeUser(APPROVER_ID, '직접등록결재', APPROVER_ROLE, APPROVER_PERMISSIONS);
    cookie = await login(LOGIN_ID);
    approverCookie = await login(APPROVER_ID);
  }

  async function login(loginId: string): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 우리 접두어 공장 · 우리 계정이 남긴 것만 지운다 — 다른 스위트의 흔적은 건드리지 않는다. */
  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const owners = `SELECT app_user_id FROM app.app_user WHERE login_id IN ('${LOGIN_ID}', '${APPROVER_ID}')`;
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.inventory_balance WHERE plant_id IN (${plants})`);
    // 재고원장 줄은 트리거가 DELETE 를 막는다 — 다른 재고 스위트(`inventory-adjustment` 등)와 같은 TRUNCATE 로 비운다.
    await prisma.$executeRawUnsafe(
      `TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM inventory.stock_direct_registration WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(`DELETE FROM planning.production_order WHERE production_order_no LIKE '${PREFIX}%'`);
    // 승인이 세운 검사 요청(생략 기록)이 LOT 을 가리킨다 — LOT 보다 먼저 지운다.
    await prisma.$executeRawUnsafe(
      `DELETE FROM quality.inspection_request WHERE lot_id IN (SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants}))`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM trace.lot WHERE plant_id IN (${plants})`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM app.approval_step WHERE approval_request_id IN
        (SELECT approval_request_id FROM app.approval_request WHERE requested_by IN (${owners}))`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM app.approval_request WHERE requested_by IN (${owners})`);
    // 앞 회차가 중간에 멈춰 남긴 결재선도 짚는다 — 단계가 우리 결재자를 가리키는 결재선이다.
    const ourRoutes = await prisma.$queryRawUnsafe<{ approval_route_id: bigint }[]>(
      `SELECT DISTINCT approval_route_id FROM app.approval_route_step WHERE approver_user_id IN (${owners})`,
    );
    routeIds.push(...ourRoutes.map((route) => route.approval_route_id));
    await prisma.$executeRawUnsafe(`DELETE FROM app.approval_route_step WHERE approver_user_id IN (${owners})`);
    if (routeIds.length > 0) {
      await prisma.approval_route.deleteMany({ where: { approval_route_id: { in: routeIds } } });
      routeIds.length = 0;
    }
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
    for (const loginId of [LOGIN_ID, APPROVER_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: loginId } });
      if (!target) continue;
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    for (const code of [ROLE, APPROVER_ROLE]) {
      const role = await prisma.role.findUnique({ where: { role_code: code } });
      if (!role) continue;
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
