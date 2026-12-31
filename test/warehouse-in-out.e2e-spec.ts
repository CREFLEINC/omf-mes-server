/** 창고 입출고 내역 — PDA 재고 조회(omf-mes-client#3393). 원장을 직접 넣고 계약 경로로 읽는다. */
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
import { InventoryPostingModule, InventoryPostingService } from '../src/core/inventory-posting';
import { PostingEndpoint, PostingInput } from '../src/core/inventory-posting/posting.types';
import { PrismaService } from '../src/prisma/prisma.service';

const RUN = `WIO${Date.now().toString(36).toUpperCase()}`;
const DAY = '2026-03-10';
/** 공장(UTC+7) 날짜로 DAY 의 시각. */
const at = (time: string, day = DAY): Date => new Date(`${day}T${time}+07:00`);

interface Entry { inventoryTransactionLineId: number; documentNo: string; [field: string]: unknown }

describe('창고 입출고 내역 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  let plantId: number;
  let unitId: bigint;
  let uomId: number;
  let itemId: number;
  let material: PostingEndpoint;
  let production: PostingEndpoint;
  let foreign: PostingEndpoint;
  const lots: number[] = [];
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule, InventoryPostingModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    posting = app.get(InventoryPostingService);
    await makeMasters();
    await makeLedger();
  });

  afterAll(() => app.close());

  it('⭐ 자재 창고 입고 — 한 번에 적치한 전표들은 한 줄이고, 분할 · 창고 안 이동 · 취소가 만든 반대 거래는 없다', async () => {
    const body = await list('PDA', material, 'IN');
    expect(body.items.map((row) => [row.documentNo, row.documentCount, row.lotCount, row.qty, row.counterpartTypeCode, row.cancelled])).toEqual([
      [no('GR1'), 2, 2, 100, 'SUPPLIER', false],
    ]);
    expect(body.page.total).toBe(1);
  });

  it('⭐ 자재 창고 출고 — 보낸 때 나오고, 취소한 것은 원래 줄 하나에 취소로 표시된다', async () => {
    const body = await list('PDA', material, 'OUT');
    expect(body.items.map((row) => [row.documentNo, row.qty, row.counterpartTypeCode, row.counterpartWarehouseCode, row.cancelled])).toEqual([
      [no('ST'), 5, 'WAREHOUSE', `${RUN}-P`, false],
      [no('DISPOSE'), 1, 'DISPOSAL', null, false],
      [no('RETURN'), 2, 'SUPPLIER_RETURN', null, false],
      [no('GI-CANCEL'), 4, 'WAREHOUSE', `${RUN}-P`, true],
      [no('GI'), 30, 'WAREHOUSE', `${RUN}-P`, false],
    ]);
  });

  it('⭐ 생산 창고 입고 — 이동 중은 받은 때 나오고 보낸 곳은 원래 창고다', async () => {
    const body = await list('PDA', production, 'IN');
    expect(body.items.map((row) => [row.documentNo, row.occurredAt, row.qty, row.counterpartWarehouseCode])).toEqual([
      [no('ST'), at('17:00:00').toISOString(), 5, `${RUN}-M`],
      [no('SR'), at('11:00:00').toISOString(), 30, `${RUN}-M`],
    ]);
  });

  it('기간은 공장 날짜로 자른다 — 새벽 출고는 그날이고, 자정에 나간 것은 다음 날이다', async () => {
    const next = await list('PDA', production, 'OUT', { dateFrom: '2026-03-11', dateTo: '2026-03-11' });
    expect(next.items.map((row) => row.documentNo)).toEqual([no('MIDNIGHT')]);
    const same = await list('PDA', production, 'OUT');
    expect(same.items.map((row) => row.documentNo)).toEqual([no('DAWN')]);
  });

  it('품목 이름 일부로 거르고, 마지막 쪽을 넘겨도 건수는 그대로다', async () => {
    expect((await list('PDA', material, 'OUT', { itemQuery: ` ${RUN.toLowerCase()}-it ` })).page.total).toBe(5);
    expect((await list('PDA', material, 'OUT', { itemQuery: '없는품목' })).page.total).toBe(0);
    const beyond = await list('PDA', material, 'OUT', { page: '9' });
    expect(beyond.items).toEqual([]);
    expect(beyond.page.total).toBe(5);
  });

  it('상세는 그 줄에 합친 LOT 만 준다 — 방향이 다르면 404 다', async () => {
    const [row] = (await list('PDA', material, 'IN')).items;
    const detail = await get('PDA', `/${row.inventoryTransactionLineId}/lots`, material, 'IN').expect(200);
    valid('/inventory/warehouse-in-outs/{inventoryTransactionLineId}/lots', detail.body);
    expect(detail.body.items.map((lot: Entry) => [lot.lotNo, lot.documentNo, lot.qty, lot.locationCode])).toEqual([
      [`${RUN}-L0`, no('GR1'), 60, `${RUN}-M`], [`${RUN}-L1`, no('GR2'), 40, `${RUN}-M`],
    ]);
    await get('PDA', `/${row.inventoryTransactionLineId}/lots`, material, 'OUT').expect(404);
  });

  it('31일까지 되고 32일 · 거꾸로 된 기간은 400 이다', async () => {
    await list('PDA', material, 'IN', { dateFrom: '2026-03-01', dateTo: '2026-03-31' });
    for (const [dateFrom, dateTo] of [['2026-03-01', '2026-04-01'], ['2026-03-10', '2026-03-09']]) {
      const rejected = await get('PDA', '', material, 'IN', { dateFrom, dateTo }).expect(400);
      expect(rejected.body.errors).toMatchObject([{ field: 'dateTo', code: 'RANGE' }]);
    }
  });

  it('창고 없는 PDA · 다른 공장의 창고 · POP 은 401 이다', async () => {
    for (const path of ['', '/1/lots']) {
      await get('PDA-NONE', path, material, 'IN').expect(401);
      await get('PDA', path, foreign, 'IN').expect(401);
      await get('POP', path, material, 'IN').expect(401);
    }
  });

  const no = (name: string): string => `${RUN}-${name}`;

  function get(key: string, path: string, place: PostingEndpoint, directionCode: string, over: Record<string, string> = {}) {
    const period = path === '' ? { dateFrom: DAY, dateTo: DAY, ...over } : {};
    return request(app.getHttpServer()).get(`/api/inventory/warehouse-in-outs${path}`)
      .query({ warehouseId: place.warehouseId, directionCode, ...period }).set('Authorization', `Bearer ${tokens[key]}`);
  }

  async function list(key: string, place: PostingEndpoint, direction: string, over?: Record<string, string>): Promise<{ items: Entry[]; page: { total: number } }> {
    const response = await get(key, '', place, direction, over).expect(200);
    valid('/inventory/warehouse-in-outs', response.body);
    return response.body;
  }

  function valid(path: string, body: unknown): void {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double']) ajv.addFormat(format, true);
    ajv.addSchema(JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object, 'https://omf.invalid/c');
    const validate = ajv.compile({ $ref: `https://omf.invalid/c#/paths/${path.replace(/\//g, '~1')}/get/responses/200/content/application~1json/schema` });
    expect(validate(body) ? [] : validate.errors).toEqual([]);
  }

  async function makeLedger(): Promise<void> {
    const line = (lot: number, qty: number, from?: PostingEndpoint, to?: PostingEndpoint) => ({
      itemId, lotId: lots[lot], qty, uomId, ownershipTypeCode: 'OWNED', ...(from && { from }), ...(to && { to }),
    });
    const transit = { ...production, inventoryStatusCode: 'IN_TRANSIT' };
    const now = at('08:00:00');
    const receipt = (name: string) => prisma.goods_receipt.create({ data: {
      goods_receipt_no: no(name), receipt_type_code: 'MATERIAL', plant_id: plantId, warehouse_id: material.warehouseId, receipt_datetime: now, status_code: 'POSTED' } });
    const issue = (name: string, type: string, more: object = {}) => prisma.goods_issue.create({ data: {
      goods_issue_no: no(name), issue_type_code: type, source_document_type_code: 'PICKING_ORDER', source_document_id: 1,
      source_warehouse_id: material.warehouseId, issued_at: now, status_code: 'POSTED', ...more } });

    for (const [index, name] of ['GR1', 'GR2'].entries()) {
      await post('GOODS_RECEIPT', name, (await receipt(name)).goods_receipt_id, now, [line(index, index === 0 ? 60 : 40, undefined, material)]);
    }
    await post('LOT_SPLIT', 'SPLIT', 1n, at('08:10:00'), [line(0, 10, material), line(2, 10, undefined, material)]);
    await post('STOCK_TRANSFER', 'PT', 1n, at('08:20:00'), [line(1, 3, material, { ...material, qualityStatusCode: 'HOLD' })]);

    const sent = await issue('GI', 'PRODUCTION', { in_transit: true });
    await post('GOODS_ISSUE', 'GI', sent.goods_issue_id, at('10:00:00'), [line(0, 30, material, transit)]);
    const received = await prisma.shopfloor_receipt.create({ data: {
      shopfloor_receipt_no: no('SR'), goods_issue_id: sent.goods_issue_id, destination_location_id: production.locationId, received_at: now, status_code: 'POSTED' } });
    await post('SHOPFLOOR_RECEIPT', 'SR', received.shopfloor_receipt_id, at('11:00:00'), [line(0, 30, transit, production)]);

    const cancelled = await post('GOODS_ISSUE', 'GI-CANCEL', (await issue('GI-CANCEL', 'PRODUCTION')).goods_issue_id, at('12:00:00'), [line(0, 4, material, transit)]);
    await prisma.$transaction((tx) => posting.reverse(tx, { inventoryTransactionId: cancelled, businessDate: DAY, occurredAt: at('12:30:00') }));

    await post('GOODS_ISSUE', 'RETURN', (await issue('RETURN', 'SUPPLIER_RETURN')).goods_issue_id, at('13:00:00'), [line(1, 2, material)]);
    const user = await prisma.app_user.create({ data: { login_id: RUN.toLowerCase(), user_name: RUN, status_code: 'EMPLOYED' } });
    const approval = await prisma.approval_request.create({ data: {
      approval_request_no: no('AR'), approval_type_code: 'GOODS_ISSUE_DISPOSAL', target_type_code: 'GOODS_ISSUE', target_id: 1,
      requested_at: now, requested_by: user.app_user_id, status_code: 'APPROVED', reason: '폐기' } });
    const disposal = await issue('DISPOSE', 'OTHER', { approval_request_id: approval.approval_request_id });
    await post('GOODS_ISSUE', 'DISPOSE', disposal.goods_issue_id, at('14:00:00'), [line(1, 1, material)]);

    const transfer = await prisma.stock_transfer.create({ data: {
      stock_transfer_no: no('ST'), transfer_type_code: 'WAREHOUSE', from_business_unit_id: unitId, to_business_unit_id: unitId,
      from_warehouse_id: material.warehouseId, to_warehouse_id: production.warehouseId,
      requested_at: now, status_code: 'RECEIVED' } });
    await post('STOCK_TRANSFER', 'ST', transfer.stock_transfer_id, at('16:00:00'), [line(1, 5, material, transit)]);
    await post('STOCK_TRANSFER', 'ST-A', transfer.stock_transfer_id, at('17:00:00'), [line(1, 5, transit, production)]);

    // 03:00(+07) 은 UTC 로 전날 20시, 다음 날 00:00(+07) 은 UTC 로 같은 날 17시다.
    await post('INVENTORY_ADJUSTMENT', 'SEED', 1n, at('09:00:00', '2026-03-05'), [line(0, 2, undefined, production)]);
    await post('IN_PROCESS_INPUT', 'DAWN', 1n, at('03:00:00'), [line(0, 1, production)]);
    await post('IN_PROCESS_INPUT', 'MIDNIGHT', 1n, at('00:00:00', '2026-03-11'), [line(0, 1, production)]);
  }

  async function post(type: string, name: string, documentId: bigint, occurredAt: Date, postingLines: PostingInput['lines']): Promise<bigint> {
    const input: PostingInput = {
      businessDate: DAY, occurredAt, transactionTypeCode: type, transactionNo: no(name), statusCode: 'POSTED', plantId,
      sourceDocumentTypeCode: type, sourceDocumentId: Number(documentId), idempotencyKey: randomUUID(), lines: postingLines,
    };
    return (await prisma.$transaction((tx) => posting.post(tx, input))).inventoryTransactionId;
  }

  async function makeMasters(): Promise<void> {
    const zone = { timezone_code: 'Asia/Ho_Chi_Minh' };
    const entity = await prisma.legal_entity.create({ data: { legal_entity_code: RUN, legal_entity_name: RUN, country_code: 'VN', ...zone } });
    const unit = await prisma.business_unit.create({ data: { legal_entity_id: entity.legal_entity_id, business_unit_code: RUN, business_unit_name: RUN } });
    unitId = unit.business_unit_id;
    const [plant, other] = await Promise.all(['1', '2'].map((suffix) => prisma.plant.create({ data: {
      legal_entity_id: entity.legal_entity_id, plant_code: `${RUN}-${suffix}`, plant_name: RUN, ...zone } })));
    plantId = Number(plant.plant_id);
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({ data: {
      item_code: `${RUN}-IT`, item_name: '입출고검사품목', item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id, lot_controlled: true } });
    itemId = Number(item.item_id);
    for (const index of [0, 1, 2]) {
      const lot = await prisma.lot.create({ data: {
        lot_no: `${RUN}-L${index}`, item_id: item.item_id, lot_type_code: 'MATERIAL', plant_id: plant.plant_id, initial_qty: 1, uom_id: uom.uom_id,
        source_type_code: 'INBOUND_RECEIPT', source_id: 1, status_code: 'NORMAL' } });
      lots.push(Number(lot.lot_id));
    }
    const place = async (suffix: string, plantOf: bigint): Promise<PostingEndpoint> => {
      const code = `${RUN}-${suffix}`;
      const warehouse = await prisma.warehouse.create({ data: {
        plant_id: plantOf, business_unit_id: unit.business_unit_id, warehouse_code: code, warehouse_name: code, warehouse_type_code: 'RAW', management_level_code: 'LOCATION' } });
      const location = await prisma.location.create({ data: { warehouse_id: warehouse.warehouse_id, location_code: code, location_name: code, location_type_code: 'BIN' } });
      return { warehouseId: Number(warehouse.warehouse_id), locationId: Number(location.location_id), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' };
    };
    material = await place('M', plant.plant_id);
    production = await place('P', plant.plant_id);
    foreign = await place('F', other.plant_id);
    for (const [key, type, warehouseId] of [['PDA', 'MOBILE', material.warehouseId], ['PDA-NONE', 'MOBILE', null], ['POP', 'POP', material.warehouseId]] as const) {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${RUN}-${key}`, plant_id: plant.plant_id, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouseId } });
      tokens[key] = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId });
    }
  }
});
