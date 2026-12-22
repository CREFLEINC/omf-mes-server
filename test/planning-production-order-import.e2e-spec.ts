/**
 * ERP W/O 엑셀 업로드(사용자 결정 2026-12-17 · OA FS-540 시험) — 줄 검사와 등록.
 *
 * 엑셀은 화면이 읽는다. 여기서는 화면이 보내는 줄로 부른다.
 */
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
import { ImportLineInput, ImportLineView } from '../src/planning/production-order/production-order-import.service';
import { ProductionOrderImportSignal } from '../src/planning/production-order/production-order-import-signal';
import { PrismaService } from '../src/prisma/prisma.service';

const RUN = randomUUID().slice(0, 6).toUpperCase();
const PREFIX = `E2E_POI_${RUN}`;
/** `erp_storage_location_code` 는 7자까지다. */
const FG = `F${RUN}`;
const MATERIAL = `M${RUN}`;

describe('ERP W/O 엑셀 업로드 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let seq = 0;
  const ids: Record<string, bigint> = {};
  const cookies: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await fixtures();
  });

  afterAll(async () => {
    await app.close();
  });

  const line = (patch: ImportLineInput = {}): ImportLineInput => ({
    productionOrderNo: `${PREFIX}-${++seq}`, itemCode: PREFIX, orderQty: 21, uomCode: 'EA', plannedStartDate: '2026-07-13', dueDate: '2026-07-14',
    operationNo: '1', storageLocationCode: FG, orderStatus: 'Release', producedQty: 0, ...patch,
  });
  const validate = (lines: ImportLineInput[], cookie = cookies.web) =>
    request(app.getHttpServer())
      .post('/api/planning/production-order-imports:validate')
      .set('Cookie', cookie)
      .send({ plantId: Number(ids.plant), lines });
  const register = (lines: ImportLineInput[], options: { cookie?: string; key?: string } = {}) =>
    request(app.getHttpServer())
      .post('/api/planning/production-order-imports')
      .set('Cookie', options.cookie ?? cookies.web)
      .set('Idempotency-Key', options.key ?? randomUUID())
      .send({ plantId: Number(ids.plant), lines });
  const saved = (no: string | null | undefined) => prisma.production_order.findUnique({ where: { production_order_no: no as string } });

  it('검사 — 찾은 값과 줄마다 사유를 주고 아무것도 쓰지 않는다', async () => {
    const [good, bad] = [line(), line({ orderStatus: 'Close' })];

    const response = await validate([good, bad]).expect(200);

    expect(validator('POST /planning/production-order-imports:validate')(response.body)).toEqual([]);
    expect(response.body).toMatchObject({ lineCount: 2, errorLineCount: 1, lines: [
      { index: 0, productionOrderNo: good.productionOrderNo, itemId: Number(ids.item), itemName: PREFIX, warehouseName: FG, errors: [] },
      { index: 1, errors: [{ field: 'orderStatus' }] },
    ] });
    expect(await saved(good.productionOrderNo)).toBeNull();
  });

  it.each<[string, string, string, () => ImportLineInput]>([
    ['번호 없음', 'productionOrderNo', 'REQUIRED', () => line({ productionOrderNo: ' ' })],
    ['없는 품목', 'itemCode', 'INVALID', () => line({ itemCode: `${PREFIX}-NONE` })],
    ['꺼진 품목', 'itemCode', 'INVALID', () => line({ itemCode: `${PREFIX}-OFF` })],
    ['기본단위와 다른 단위', 'uomCode', 'INVALID', () => line({ uomCode: 'KG' })],
    ['수량 0', 'orderQty', 'RANGE', () => line({ orderQty: 0 })],
    ['착수예정일 없음', 'plannedStartDate', 'REQUIRED', () => line({ plannedStartDate: null })],
    ['공정 없음', 'operationNo', 'REQUIRED', () => line({ operationNo: null })],
    ['공정이 4자', 'operationNo', 'INVALID', () => line({ operationNo: '0010' })],
    ['창고 안 고름', 'storageLocationCode', 'REQUIRED', () => line({ storageLocationCode: null })],
    ['없는 창고', 'storageLocationCode', 'FG_WAREHOUSE_UNMAPPED', () => line({ storageLocationCode: 'ZZZ' })],
    ['자재창고', 'storageLocationCode', 'FG_WAREHOUSE_NOT_ALLOWED', () => line({ storageLocationCode: MATERIAL })],
    ['이미 생산한 W/O', 'producedQty', 'INVALID', () => line({ producedQty: 3 })],
  ])('줄 오류 — %s: 그 줄에만 사유가 온다', async (_name, fieldName, code, arrange) => {
    const response = await validate([arrange(), line()]).expect(200);

    expect(response.body.lines.map((row: ImportLineView) => row.errors.map((error) => [error.field, error.code]))).toEqual([[[fieldName, code]], []]);
  });

  it('번호 중복 — 이미 있는 번호 · 다른 ERP W/O 에 이어진 ERP 번호 · 파일 안에서 두 번째 줄', async () => {
    const first = line();
    const linked = `${PREFIX}-LINKED`;
    await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}-MES`, erp_order_no: linked, is_mes_internal: true, business_unit_id: ids.unit, plant_id: ids.plant,
      item_id: ids.item, order_qty: 1, uom_id: ids.uom, status_code: 'RECEIVED',
    } });

    const response = await validate([first, { ...first }, line({ productionOrderNo: linked })]).expect(200);

    expect(response.body.lines.map((row: ImportLineView) => row.errors.map((error) => error.code))).toEqual([[], ['UNIQUE_VIOLATION'], ['UNIQUE_VIOLATION']]);
    // 따로 보낸다 — 같은 ERP W/O 의 두 번호를 함께 보내면 한쪽 조회가 빠져도 다른 쪽이 가린다.
    const own = await validate([line({ productionOrderNo: `${PREFIX}-MES` })]).expect(200);
    expect(own.body.lines[0].errors).toMatchObject([{ code: 'UNIQUE_VIOLATION' }]);
  });

  it('등록 — ERP 가 보낸 것과 같은 일반 ERP W/O 로 선다 · 공정은 글자 그대로 · 납기는 비워도 된다', async () => {
    const [a, b] = [line(), line({ operationNo: '010', dueDate: null })];

    const response = await register([a, b]).expect(200);

    expect(validator('POST /planning/production-order-imports')(response.body)).toEqual([]);
    expect(response.body).toMatchObject({ lineCount: 2, errorLineCount: 0 });
    const row = await saved(a.productionOrderNo);
    expect(row).toMatchObject({
      production_order_id: BigInt(response.body.lines[0].productionOrderId), erp_order_no: a.productionOrderNo, is_mes_internal: false,
      plant_id: ids.plant, business_unit_id: ids.unit, item_id: ids.item, uom_id: ids.uom, erp_operation_no: '1', erp_storage_location_code: FG,
      status_code: 'RECEIVED', created_by: ids.user, planned_start_date: new Date('2026-07-13'), due_date: new Date('2026-07-14'),
    });
    expect(row?.order_qty.toNumber()).toBe(21);
    expect(await saved(b.productionOrderNo)).toMatchObject({ erp_operation_no: '010', due_date: null });
  });

  it('등록 — 오류 있는 줄만 빼고 넣는다 · 같은 파일을 다시 올리면 모두 중복이다', async () => {
    const [good, closed] = [line(), line({ orderStatus: 'Close' })];

    const first = await register([closed, good]).expect(200);
    expect(first.body).toMatchObject({ errorLineCount: 1, lines: [
      { productionOrderId: null, errors: [{ field: 'orderStatus' }] }, { productionOrderId: expect.any(Number), errors: [] },
    ] });
    expect(await saved(closed.productionOrderNo)).toBeNull();

    const again = await register([good]).expect(200);
    expect(again.body.lines[0]).toMatchObject({ productionOrderId: null, errors: [{ field: 'productionOrderNo', code: 'UNIQUE_VIOLATION' }] });
  });

  it('등록 — 같은 번호를 동시에 올려도 하나만 서고, 진 쪽은 중복으로 알린다', async () => {
    const same = line();

    const responses = await Promise.all([register([same]).expect(200), register([same]).expect(200)]);

    const lines = responses.map((response) => response.body.lines[0] as ImportLineView);
    expect(lines.filter((row) => row.productionOrderId !== null)).toHaveLength(1);
    expect(lines.flatMap((row) => row.errors.map((error) => error.code))).toEqual(['UNIQUE_VIOLATION']);
  });

  it('등록 — 같은 요청 키로 다시 보내면 처음 결과를 그대로 준다', async () => {
    const [lines, key] = [[line()], randomUUID()];
    const first = await register(lines, { key }).expect(200);

    expect((await register(lines, { key }).expect(200)).body).toEqual(first.body);
  });

  it('등록 — ERP W/O 가 하나라도 서면 자동 W/O 실행기를 깨운다 · 모든 줄이 오류면 깨우지 않는다', async () => {
    const heard = jest.fn();
    const unlisten = app.get(ProductionOrderImportSignal).listen(heard);
    try {
      await register([line({ orderStatus: 'Close' })]).expect(200);
      expect(heard).not.toHaveBeenCalled();

      await register([line({ orderStatus: 'Close' }), line()]).expect(200);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      unlisten();
    }
  });

  it('권한이 없거나 데이터 범위 밖 공장이면 403', async () => {
    await validate([line()], cookies.stranger).expect(403);
    await validate([line()], cookies.scoped).expect(403);
    await register([line()], { cookie: cookies.stranger }).expect(403);
    await register([line()], { cookie: cookies.scoped }).expect(403);
  });

  async function fixtures(): Promise<void> {
    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    ids.unit = base.business_unit_id ?? (await prisma.business_unit.findFirstOrThrow()).business_unit_id;
    for (const key of ['plant', 'otherPlant']) {
      ids[key] = (await prisma.plant.create({ data: {
        plant_code: `${PREFIX}-${key}`, plant_name: key, legal_entity_id: base.legal_entity_id, business_unit_id: ids.unit, timezone_code: 'Asia/Ho_Chi_Minh',
      } })).plant_id;
    }
    ids.uom = (await prisma.uom.findUniqueOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({ data: { item_code: PREFIX, item_name: PREFIX, item_type_code: 'FINISHED', base_uom_id: ids.uom } })).item_id;
    await prisma.item.create({ data: { item_code: `${PREFIX}-OFF`, item_name: 'OFF', item_type_code: 'FINISHED', base_uom_id: ids.uom, is_active: false } });
    for (const [code, type] of [[FG, 'PRODUCT'], [MATERIAL, 'MATERIAL']]) {
      await prisma.warehouse.create({ data: {
        plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: code, warehouse_name: code, warehouse_type_code: type, management_level_code: 'LOCATION',
      } });
    }
    for (const key of ['web', 'stranger', 'scoped']) {
      const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${key}`, user_name: key, status_code: 'EMPLOYED' } });
      if (key === 'web') ids.user = user.app_user_id;
      if (key !== 'stranger') {
        const role = await prisma.role.create({ data: { role_code: `${PREFIX}-${key}`, role_name: `엑셀 업로드 시험 ${key}` } });
        await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-02-01' } });
        await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      }
      if (key === 'scoped') await prisma.user_data_scope.create({ data: { app_user_id: user.app_user_id, plant_id: ids.otherPlant } });
      cookies[key] = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
    }
  }
});

function validator(operation: string): (body: unknown) => unknown[] {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/production-02생산실행.json'), 'utf8')) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  const validate = ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  return (body) => (validate(body) ? [] : validate.errors ?? []);
}
