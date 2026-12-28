/** 입고 · 출고 전표를 LOT 줄로 편 목록 `GET /logistics/document-progress/lines` — 엑셀 다운로드용(사용자 결정 2026-12-28). */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import type { DocumentProgressLine } from '../src/logistics/document-progress/document-line-query.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey, MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `DLN${randomUUID().slice(0, 6)}`;
const PATH = '/api/logistics/document-progress/lines';

interface Place { warehouseId: bigint; locationId: bigint }

describe('전표 LOT 줄 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plantId: bigint;
  let mat: Place;
  let prod: Place;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-13' } });
    plantId = await fx.plant('P');
    mat = await fx.warehouse(plantId, 'MAT', 'MATERIAL');
    prod = await fx.warehouse(plantId, 'PROD', 'PRODUCTION');
    await prisma.item.update({ where: { item_id: fx.items.X }, data: { erp_spec: '25KG 봉지' } });
    await prisma.location.update({ where: { location_id: mat.locationId }, data: { alias_name: 'A-01-3-01' } });
  });

  afterAll(async () => {
    const no = { startsWith: PREFIX };
    await prisma.goods_receipt_line.deleteMany({ where: { goods_receipt: { goods_receipt_no: no } } });
    await prisma.goods_receipt.deleteMany({ where: { goods_receipt_no: no } });
    await prisma.goods_issue_line.deleteMany({ where: { goods_issue: { goods_issue_no: no } } });
    await prisma.goods_issue.deleteMany({ where: { goods_issue_no: no } });
    await prisma.inbound_receipt_line.deleteMany({ where: { inbound_receipt: { inbound_receipt_no: no } } });
    await prisma.inbound_receipt.deleteMany({ where: { inbound_receipt_no: no } });
    await prisma.shipment.deleteMany({ where: { shipment_no: no } });
    await prisma.shipment_request.deleteMany({ where: { shipment_request_no: no } });
    await prisma.partner.deleteMany({ where: { partner_code: no } });
    await prisma.production_result.deleteMany({ where: { production_result_no: no } });
    await prisma.picking_line.deleteMany({ where: { picking_order: { picking_order_no: no } } });
    await prisma.picking_order.deleteMany({ where: { picking_order_no: no } });
    const line = { material_issue_request: { issue_request_no: no } };
    await prisma.material_issue_request_line_demand.deleteMany({ where: { material_issue_request_line: line } });
    await prisma.material_issue_request_line.deleteMany({ where: line });
    await prisma.material_issue_request.deleteMany({ where: { issue_request_no: no } });
    await fx.cleanup();
    await app.close();
  });

  const no = (kind: string) => `${PREFIX}-${kind}-${++seq}`;
  const lotNo = async (lotId: bigint) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).lot_no;
  const partner = async (name: string) => (await prisma.partner.create({ data: { partner_code: no('PT'), partner_name: name } })).partner_id;

  async function receipt(input: { at?: Place; when?: string; items?: ItemKey[]; expected?: number; inboundLineId?: bigint; type?: string }) {
    const at = input.at ?? mat;
    const items = input.items ?? ['X'];
    const lots: bigint[] = [];
    for (const item of items) lots.push(await fx.stock(at, item, 10));
    const head = await prisma.goods_receipt.create({ data: {
      goods_receipt_no: no('GR'), receipt_type_code: input.type ?? 'MATERIAL', plant_id: plantId, warehouse_id: at.warehouseId,
      receipt_datetime: new Date(input.when ?? '2026-05-04T02:00:00Z'), status_code: 'POSTED',
      goods_receipt_line: { create: items.map((item, index) => ({
        line_no: index + 1, item_id: fx.items[item], lot_id: lots[index], receipt_qty: 10, expected_qty: input.expected, uom_id: fx.ids.uom,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', destination_location_id: at.locationId, inbound_receipt_line_id: input.inboundLineId,
      })) },
    } });
    return { id: Number(head.goods_receipt_id), no: head.goods_receipt_no, lots };
  }

  async function issue(input: { type: string; source: string; sourceId?: bigint; to?: { type: string; id: bigint }; pickingLineId?: bigint }) {
    const lot = await fx.stock(mat, 'X', 10);
    const head = await prisma.goods_issue.create({ data: {
      goods_issue_no: no('GI'), issue_type_code: input.type, source_document_type_code: input.source, source_document_id: input.sourceId ?? 0n,
      source_warehouse_id: mat.warehouseId, destination_type_code: input.to?.type, destination_id: input.to?.id,
      issued_at: new Date('2026-05-04T02:00:00Z'), status_code: 'POSTED',
      goods_issue_line: { create: {
        line_no: 1, item_id: fx.items.X, lot_id: lot, issue_qty: 4, uom_id: fx.ids.uom, source_location_id: mat.locationId, picking_line_id: input.pickingLineId,
      } },
    } });
    return { id: Number(head.goods_issue_id), no: head.goods_issue_no };
  }

  async function lines(documentTypeCode: string, query: object) {
    const res = await request(app.getHttpServer()).get(PATH).query({ documentTypeCode, ...query }).set('Cookie', fx.cookie).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/document-progress/lines');
    validate(res.body);
    expect(validate.errors ?? []).toEqual([]);
    return res.body as { items: DocumentProgressLine[]; page: { page: number; size: number; total: number } };
  }
  const only = async (documentTypeCode: string, q: string) => {
    const { items } = await lines(documentTypeCode, { q });
    expect(items).toHaveLength(1);
    return items[0];
  };
  const keys = (items: DocumentProgressLine[]) => items.map((item) => `${item.documentId}/${item.lineNo}`);

  it('자재 입고 — LOT · 규격 · 위치 별칭 · 입하의 공급사 · 예정 수량을 한 줄에 싣는다', async () => {
    const supplierId = await partner('시험공급사');
    const inbound = await prisma.inbound_receipt.create({
      data: {
        inbound_receipt_no: no('IR'), supplier_id: supplierId, plant_id: plantId, receipt_datetime: new Date('2026-05-03T02:00:00Z'), status_code: 'POSTED',
        inbound_receipt_line: { create: {
          line_no: 1, item_id: fx.items.X, received_qty: 10, uom_id: fx.ids.uom, supplier_lot_label_attached: false, inspection_required: false, status_code: 'POSTED',
        } },
      },
      include: { inbound_receipt_line: true },
    });
    const made = await receipt({ expected: 12, inboundLineId: inbound.inbound_receipt_line[0].inbound_receipt_line_id });
    const uom = await prisma.uom.findUniqueOrThrow({ where: { uom_id: fx.ids.uom } });
    expect(await only('GOODS_RECEIPT', made.no)).toEqual({
      documentId: made.id, documentNo: made.no, documentDate: '2026-05-04', documentSubTypeCode: 'MATERIAL', statusCode: 'POSTED',
      warehouse: { code: `${PREFIX}-MAT`, name: 'MAT' }, toWarehouse: null,
      supplier: { code: expect.stringContaining(PREFIX), name: '시험공급사' }, customer: null, productionLines: [],
      lineNo: 1, itemCode: `${PREFIX}-X`, itemName: 'X', spec: '25KG 봉지', lotNo: await lotNo(made.lots[0]),
      location: { code: `${PREFIX}-MAT-01`, name: 'MAT', alias: 'A-01-3-01' }, plannedQty: 12, processedQty: 10, unitCode: uom.uom_code,
    });
  });

  it('제품 입고는 공급사가 null 이고, 예정 수량이 없으면 처리 수량과 같다', async () => {
    const made = await receipt({ type: 'PRODUCT' });
    expect(await only('GOODS_RECEIPT', made.no)).toMatchObject({ supplier: null, plannedQty: 10, processedQty: 10 });
  });

  it('일자 · 전표 내림차순, 줄 번호 오름차순 — 전표 중간에서 쪽이 갈려도 빠지거나 겹치지 않는다', async () => {
    const at = await fx.warehouse(plantId, 'SORT', 'MATERIAL');
    const older = await receipt({ at, when: '2026-05-01T02:00:00Z' });
    const first = await receipt({ at, items: ['X', 'Y', 'Z'] });
    const second = await receipt({ at, items: ['Y', 'X'] });
    await receipt({ when: '2026-05-09T02:00:00Z' });

    const query = { warehouseId: Number(at.warehouseId) };
    const expected = [`${second.id}/1`, `${second.id}/2`, `${first.id}/1`, `${first.id}/2`, `${first.id}/3`, `${older.id}/1`];
    expect(keys((await lines('GOODS_RECEIPT', query)).items)).toEqual(expected);
    const pages = [];
    for (const page of [1, 2, 3]) pages.push(await lines('GOODS_RECEIPT', { ...query, page, size: 2 }));
    expect(pages.flatMap((page) => keys(page.items))).toEqual(expected);
    expect(pages.map((page) => page.page.total)).toEqual([6, 6, 6]);
    expect(keys((await lines('GOODS_RECEIPT', { ...query, documentDateFrom: '2026-05-02' })).items)).toEqual(expected.slice(0, 5));
  });

  it('cancellableOnly — 취소할 수 없는 전표의 줄만 빠지고, 빈 쪽도 total · size 는 거르기 전 값이다', async () => {
    const at = await fx.warehouse(plantId, 'CANCEL', 'MATERIAL');
    const open = await receipt({ at });
    const blocked = await receipt({ at, items: ['X', 'Y'] });
    await issue({ type: 'SUPPLIER_RETURN', source: 'GOODS_RECEIPT', sourceId: BigInt(blocked.id) });
    const query = { warehouseId: Number(at.warehouseId), cancellableOnly: true };
    expect(keys((await lines('GOODS_RECEIPT', query)).items)).toEqual([`${open.id}/1`]);
    expect(await lines('GOODS_RECEIPT', { ...query, size: 2 })).toEqual({ items: [], page: { page: 1, size: 2, total: 3 } });
  });

  it('피킹 출고 — 받는 창고와, 그 요청 줄의 W/O 라인을 겹치지 않게 싣는다', async () => {
    const lineA = await fx.line('P', 'LA', null);
    const lineB = await fx.line('P', 'LB', null);
    const workOrders = [];
    for (const lineId of [lineA, lineA, lineB]) workOrders.push(await fx.workOrder({ plantKey: 'P', lineId, operation: 'X20', productionDate: '2026-05-05' }));
    const demanded = await prisma.material_issue_request.create({
      data: {
        issue_request_no: no('MR'), status_code: 'REGISTERED', request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT',
        source_warehouse_id: mat.warehouseId, destination_location_id: prod.locationId,
        material_issue_request_line: { create: { line_no: 1, item_id: fx.items.X, requested_qty: 4, uom_id: fx.ids.uom } },
      },
      include: { material_issue_request_line: true },
    });
    const requestLineId = demanded.material_issue_request_line[0].material_issue_request_line_id;
    await prisma.material_issue_request_line_demand.createMany({
      data: workOrders.map((work_order_id) => ({ material_issue_request_line_id: requestLineId, work_order_id })),
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_order_no: no('PK'), picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: demanded.material_issue_request_id, warehouse_id: mat.warehouseId, status_code: 'POSTED',
        picking_line: { create: {
          line_no: 1, item_id: fx.items.X, lot_id: await fx.stock(mat, 'X', 4), location_id: mat.locationId, planned_qty: 4, uom_id: fx.ids.uom,
          status_code: 'POSTED', material_issue_request_line_id: requestLineId,
        } },
      },
      include: { picking_line: true },
    });
    const made = await issue({
      type: 'PRODUCTION', source: 'PICKING_ORDER', sourceId: order.picking_order_id, to: { type: 'LOCATION', id: prod.locationId },
      pickingLineId: order.picking_line[0].picking_line_id,
    });
    const row = await only('GOODS_ISSUE', made.no);
    expect(row).toMatchObject({
      warehouse: { code: `${PREFIX}-MAT` }, toWarehouse: { code: `${PREFIX}-PROD`, name: 'PROD' }, supplier: null, customer: null, plannedQty: 4, processedQty: 4,
    });
    expect(row.productionLines).toEqual([
      { lineCode: `${PREFIX}-LA`, lineName: 'LA', nameVi: null }, { lineCode: `${PREFIX}-LB`, lineName: 'LB', nameVi: null },
    ]);
  });

  it('실적이 자동으로 뺀 출고는 그 실적의 W/O 라인, 공급사 반품은 라인도 받는 창고도 없다', async () => {
    const lineId = await fx.line('P', 'LC', null);
    const resultId = await fx.result(await fx.workOrder({ plantKey: 'P', lineId, operation: 'X20', productionDate: '2026-05-05' }), 1);
    const auto = await issue({ type: 'PRODUCTION', source: 'PRODUCTION_RESULT', sourceId: resultId });
    expect((await only('GOODS_ISSUE', auto.no)).productionLines).toEqual([{ lineCode: `${PREFIX}-LC`, lineName: 'LC', nameVi: null }]);
    const returned = await issue({ type: 'SUPPLIER_RETURN', source: 'GOODS_RECEIPT', to: { type: 'PARTNER', id: prod.locationId } });
    expect(await only('GOODS_ISSUE', returned.no)).toMatchObject({ toWarehouse: null, customer: null, productionLines: [] });
  });

  it('출하는 출하 요청의 고객사, 추적 시스템이 올린 출하는 null', async () => {
    const shipment = await prisma.shipment.create({ data: {
      shipment_no: no('SH'), status_code: 'POSTED', warehouse: { connect: { warehouse_id: mat.warehouseId } },
      shipment_request: { create: {
        shipment_request_no: no('SR'), requested_ship_date: new Date('2026-05-04T00:00:00Z'), status_code: 'POSTED',
        partner_shipment_request_customer_idTopartner: { connect: { partner_id: await partner('시험고객사') } },
        partner_shipment_request_ship_to_partner_idTopartner: { connect: { partner_id: await partner('납품처') } },
      } },
    } });
    const shipped = await issue({ type: 'SHIPMENT', source: 'SHIPMENT', sourceId: shipment.shipment_id });
    expect((await only('GOODS_ISSUE', shipped.no)).customer).toMatchObject({ name: '시험고객사' });
    const tracked = await issue({ type: 'SHIPMENT', source: 'TRACKING_TRANSMISSION', sourceId: shipment.shipment_id });
    expect((await only('GOODS_ISSUE', tracked.no)).customer).toBeNull();
  });
});
