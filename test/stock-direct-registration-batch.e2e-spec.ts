/**
 * 재고 직접 등록 엑셀 묶음(omf-all-around#495) — 코드로 보낸 줄을 실제 기준정보로 찾아 줄마다 오류를 돌려준다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-sdb-probe';
const PASSWORD = '엑셀-묶음-비밀번호';
const PREFIX = 'SDBE2E';
const ROLE = 'E2E_SDB';
const MATERIAL_TAB = ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'SEMI_FINISHED'];

interface LineResult {
  index: number;
  itemName: string | null;
  uomCode: string | null;
  lotTypeCode: string | null;
  warehouseName: string | null;
  qtyPerPackage: number | null;
  errors: { field: string; code: string }[];
}

describe('재고 직접 등록 엑셀 묶음 — 검사 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let plantId: number;
  let uomCode: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const line = (over: Record<string, unknown> = {}) => ({
    itemCode: `${PREFIX}-RAW`, warehouseCode: `${PREFIX}-WH`, locationCode: `${PREFIX}-LEAF`, quantity: 10, ...over,
  });

  function validate(body: Record<string, unknown>): request.Test {
    return request(app.getHttpServer())
      .post('/api/inventory/stock-direct-registration-batches:validate')
      .set('Cookie', cookie)
      .send({ plantId, itemTypeCodes: MATERIAL_TAB, ...body });
  }

  const fieldsOf = (result: LineResult) => result.errors.map((error) => `${error.field}:${error.code}`);

  it('통과한 줄은 찾은 품목 · 단위 · 창고 · LOT 종류와 포장당 수량을 돌려주고, 아무것도 쓰지 않는다', async () => {
    const before = await prisma.stock_direct_registration.count();
    const response = await validate({ lines: [
      line({ quantity: 10, packageUomCode: uomCode, packageCount: 4 }),
      line({ itemCode: `${PREFIX}-SEMI`, quantity: 3 }),
    ] }).expect(200);

    expect(response.body).toMatchObject({ lineCount: 2, errorLineCount: 0 });
    const [material, semi] = response.body.lines as LineResult[];
    expect(material).toMatchObject({
      index: 0, itemName: '묶음검사원자재', uomCode, lotTypeCode: 'MATERIAL', warehouseName: '묶음검사창고', qtyPerPackage: 2.5, errors: [],
    });
    // 반제품 품목은 공정 투입(WIP)이 아니라 창고에 넣는 생산 LOT 이다.
    expect(semi).toMatchObject({ index: 1, lotTypeCode: 'PRODUCTION', errors: [] });
    expect(await prisma.stock_direct_registration.count()).toBe(before);
  });

  it('줄 오류 — 탭 범위 밖 품목 · 맨 아래가 아닌 위치 · 다른 창고 위치 · 빈 필수 칸 · 나누어떨어지지 않는 포장 · 생산 품목 포장 · 포장 한쪽만', async () => {
    const response = await validate({ lines: [
      line({ itemCode: `${PREFIX}-FG` }),
      line({ locationCode: `${PREFIX}-PARENT` }),
      line({ locationCode: `${PREFIX}-OTHER-LOC` }),
      { quantity: null },
      line({ quantity: 10, packageUomCode: uomCode, packageCount: 3 }),
      line({ itemCode: `${PREFIX}-SEMI`, packageUomCode: uomCode, packageCount: 2 }),
      line({ packageCount: 2 }),
      line({ itemCode: `${PREFIX}-NONE`, warehouseCode: `${PREFIX}-NOWH` }),
    ] }).expect(200);

    const lines = response.body.lines as LineResult[];
    expect(response.body.errorLineCount).toBe(8);
    expect(fieldsOf(lines[0])).toEqual(['itemCode:INVALID']);
    expect(fieldsOf(lines[1])).toEqual(['locationCode:INVALID']);
    expect(fieldsOf(lines[2])).toEqual(['locationCode:INVALID']);
    expect(fieldsOf(lines[3])).toEqual(['itemCode:REQUIRED', 'warehouseCode:REQUIRED', 'locationCode:REQUIRED', 'quantity:REQUIRED']);
    expect(fieldsOf(lines[4])).toEqual(['packageCount:INVALID']);
    expect(fieldsOf(lines[5])).toEqual(['packageUomCode:INVALID']);
    expect(fieldsOf(lines[6])).toEqual(['packageUomCode:REQUIRED']);
    // 창고를 못 찾으면 위치가 그 창고 것인지는 따지지 않는다.
    expect(fieldsOf(lines[7])).toEqual(['itemCode:INVALID', 'warehouseCode:INVALID']);
  });

  it('머리 값이 틀리면 400 — 없는 공장 · 받지 않는 품목 유형 · 모르는 사유', async () => {
    const plant = await validate({ plantId: 999_999_999, lines: [line()] }).expect(400);
    expect(plant.body.errors[0]).toMatchObject({ field: 'plantId', code: 'INVALID' });
    const types = await validate({ itemTypeCodes: ['RAW_MATERIAL', 'DEV'], lines: [line()] }).expect(400);
    expect(types.body.errors[0]).toMatchObject({ field: 'itemTypeCodes', code: 'INVALID' });
    await validate({ reasonCode: 'NO_SUCH_REASON', lines: [line()] }).expect(400);
  });

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '묶음검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '묶음검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '묶음검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    plantId = Number(plant.plant_id);
    const warehouse = (code: string, name: string) => prisma.warehouse.create({ data: {
      plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: code, warehouse_name: name,
      warehouse_type_code: 'RAW', management_level_code: 'LOCATION',
    } });
    const main = await warehouse(`${PREFIX}-WH`, '묶음검사창고');
    const other = await warehouse(`${PREFIX}-WH2`, '묶음검사다른창고');
    const location = (warehouseId: bigint, code: string, parent: bigint | null = null) => prisma.location.create({ data: {
      warehouse_id: warehouseId, location_code: code, location_name: code, location_type_code: 'BIN', parent_location_id: parent,
    } });
    const parent = await location(main.warehouse_id, `${PREFIX}-PARENT`);
    await location(main.warehouse_id, `${PREFIX}-CHILD`, parent.location_id);
    await location(main.warehouse_id, `${PREFIX}-LEAF`);
    await location(other.warehouse_id, `${PREFIX}-OTHER-LOC`);

    const uom = await prisma.uom.findFirstOrThrow();
    uomCode = uom.uom_code;
    const item = (code: string, name: string, type: string) => prisma.item.create({ data: {
      item_code: code, item_name: name, item_type_code: type, base_uom_id: uom.uom_id, lot_controlled: true, negative_stock_allowed: false,
    } });
    await item(`${PREFIX}-RAW`, '묶음검사원자재', 'RAW_MATERIAL');
    await item(`${PREFIX}-SEMI`, '묶음검사반제품', 'SEMI_FINISHED');
    await item(`${PREFIX}-FG`, '묶음검사제품', 'FINISHED');
  }

  async function makeUser(): Promise<string[]> {
    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '묶음검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '묶음검사' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-17' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** 우리 접두어 · 우리 계정이 남긴 것만 지운다. */
  async function cleanup(): Promise<void> {
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%' AND parent_location_id IS NOT NULL`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
