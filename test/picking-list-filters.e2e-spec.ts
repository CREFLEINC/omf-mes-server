/**
 * 피킹 목록을 쪽으로 나눠 읽는 조건(창고 POP 「출고 요청」 P-06-05 · 사용자 승인 2026-12-26) — 거르기와 순서를 서버가 해야 뒤쪽 쪽의
 * 요청도 찾는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `PLF${randomUUID().slice(0, 6)}`;

type Head = { work_order_id?: bigint; demand_work_order_id?: bigint; required_at?: Date; is_urgent?: boolean };

describe('피킹 목록의 조건과 납기 순서 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let mat: Place;
  let prod: Place;
  let seq = 0;
  /** 이름 → 지시서 id. 만든 순서가 납기 순서와 다르다. */
  const id: Record<string, number> = {};
  let cancelledWo: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    const plantId = await fx.plant('A', 'Asia/Ho_Chi_Minh');
    prod = await fx.warehouse(plantId, 'PROD');
    mat = await fx.warehouse(plantId, 'MAT', 'MATERIAL');
    const lot = await fx.stock(mat, 'X', 1_000);
    const department = await fx.department('D', [prod.warehouseId]);
    const work = async (line: string) => fx.workOrder({ plantKey: 'A', lineId: await fx.line('A', line, department), operation: 'X20', productionDate: '2027-01-20' });
    const [planned, demanded, cancelled] = [await work('LINE-P'), await work('LINE-D'), await work('LINE-C')];
    const plan = await prisma.work_order.update({ where: { work_order_id: planned }, data: { work_order_no: `${PREFIX}-PLANNED` } });
    await prisma.production_plan.update({ where: { production_plan_id: plan.production_plan_id as bigint }, data: { plan_date: new Date('2027-01-09') } });
    cancelledWo = (await prisma.work_order.update({ where: { work_order_id: cancelled }, data: { status_code: 'CANCELLED' } })).work_order_no;

    await order('done8', ['X'], { required_at: new Date('2027-01-08T03:00:00Z'), is_urgent: true }, 'POSTED');
    await order('noDue', ['X']);
    // 현지로는 1월 11일 00:30 — UTC 날짜는 1월 10일이다.
    await order('due11', ['X', 'Z'], { required_at: new Date('2027-01-10T17:30:00Z') });
    await order('urgent12', ['Y'], { required_at: new Date('2027-01-12T03:00:00Z'), is_urgent: true });
    await order('done15', ['X'], { required_at: new Date('2027-01-15T03:00:00Z') }, 'POSTED');
    await order('plan9', ['X'], { work_order_id: planned });
    await order('cancelled', ['X'], { required_at: new Date('2027-01-01T03:00:00Z') }, 'CANCELLED');

    const linesOf = async (name: string) => (await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: id[name] } })).source_document_id;
    const demandLine = await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: await linesOf('noDue') } });
    await prisma.material_issue_request_line_demand.createMany({
      data: [demanded, cancelled].map((work_order_id) => ({ material_issue_request_line_id: demandLine.material_issue_request_line_id, work_order_id })),
    });
    await prisma.picking_line.create({
      data: {
        picking_order_id: id.plan9, line_no: 1, item_id: fx.items.X, lot_id: lot, location_id: mat.locationId, planned_qty: 5, picked_qty: 5,
        uom_id: fx.ids.uom, status_code: 'REGISTERED', recommended: false,
      },
    });
    // 출하 피킹 — 원천 id 가 출고 요청의 id 와 같아도 그 요청의 지시서가 아니다.
    await picking('shipment', 'SHIPMENT_REQUEST', await linesOf('due11'), 'REGISTERED');
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const OPEN = ['urgent12', 'plan9', 'due11', 'noDue'];
  const ALL = [...OPEN, 'done15', 'done8'];

  it('납기순 — 긴급 먼저, 이른 납기 순, 납기 없는 것, 그 뒤에 끝난 것을 최근 납기부터. 쪽을 나눠도 빠지거나 겹치지 않는다', async () => {
    const query = { progress: 'ALL', sort: 'due', sourceDocumentTypeCode: 'MATERIAL_ISSUE_REQUEST' };
    expect(await names(query)).toEqual(ALL);

    const pages = [await list({ ...query, size: 4 }), await list({ ...query, size: 4, page: 2 }), await list({ ...query, size: 4, page: 3 })];
    expect(pages.map((body) => body.page.total)).toEqual([6, 6, 6]);
    expect(pages.flatMap((body) => namesOf(body))).toEqual(ALL);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders');
    expect(validate(pages[0]) ? [] : validate.errors).toEqual([]);
  });

  it.each([
    ['OPEN', OPEN],
    ['NO_STOCK', ['urgent12']],
    ['WAITING', ['due11', 'noDue']],
    ['PICKING', ['plan9']],
    ['DONE', ['done15', 'done8']],
  ])('진행 상태 %s', async (progress, expected) => {
    const body = await list({ progress, sort: 'due', sourceDocumentTypeCode: 'MATERIAL_ISSUE_REQUEST', size: 1 });
    expect(body.page.total).toBe(expected.length);
    expect(namesOf(body)).toEqual(expected.slice(0, 1));
    expect(await names({ progress, sort: 'due', sourceDocumentTypeCode: 'MATERIAL_ISSUE_REQUEST' })).toEqual(expected);
  });

  it('납기 기간은 공장 현지 날짜로 양 끝을 포함한다 — 도착 기한이 없으면 계획 날짜로 본다', async () => {
    const between = (dueFrom: string, dueTo: string) => names({ progress: 'OPEN', sort: 'due', dueFrom, dueTo });
    expect(await between('2027-01-11', '2027-01-11')).toEqual(['due11']);
    expect(await between('2027-01-10', '2027-01-10')).toEqual([]);
    expect(await between('2027-01-09', '2027-01-11')).toEqual(['plan9', 'due11']);
  });

  it('검색어는 요청 번호 · 모든 줄의 품목 · 자재를 쓸 W/O 번호와 라인을 찾는다', async () => {
    const found = (q: string) => names({ progress: 'ALL', sort: 'due', q });
    expect(await found(`${PREFIX}-MIR-DUE11`.toLowerCase())).toEqual(['due11']);
    expect(await found(`${PREFIX}-Z`)).toEqual(['due11']);
    expect(await found(`${PREFIX}-planned`)).toEqual(['plan9']);
    expect(await found(`${PREFIX}-LINE-D`)).toEqual(['noDue']);
    expect(await found(cancelledWo)).toEqual([]);
    expect(await found('%')).toEqual([]);
  });

  it('lineQ 는 자재를 쓸 W/O 의 라인 코드 · 이름 · 베트남어 이름을 찾고, q 와 함께 보내면 둘 다 맞아야 한다', async () => {
    const line = (code: string) => prisma.production_line.findFirstOrThrow({ where: { line_code: `${PREFIX}-${code}` } });
    await prisma.production_line.update({ where: { production_line_id: (await line('LINE-P')).production_line_id }, data: { line_name: `${PREFIX} 사출 1호기`, name_vi: `${PREFIX} Máy ép 1` } });
    await prisma.production_line.update({ where: { production_line_id: (await line('LINE-D')).production_line_id }, data: { line_name: `${PREFIX} 사출 2호기` } });
    const found = (query: Record<string, string>) => names({ progress: 'ALL', sort: 'due', ...query });
    expect(await found({ lineQ: `${PREFIX} 사출` })).toEqual(['plan9', 'noDue']);
    expect(await found({ lineQ: `${PREFIX} 사출 1` })).toEqual(['plan9']);
    expect(await found({ lineQ: `${PREFIX} máy` })).toEqual(['plan9']);
    expect(await found({ lineQ: `${PREFIX}-line-d` })).toEqual(['noDue']);
    expect(await found({ lineQ: `${PREFIX}-LINE-C` })).toEqual([]);
    // q 만으로는 X 를 요청한 것이 모두 걸린다.
    expect(await found({ lineQ: `${PREFIX} 사출 1`, q: `${PREFIX}-X` })).toEqual(['plan9']);
    expect(await found({ lineQ: `${PREFIX}-X` })).toEqual([]);
    expect(await names({ lineQ: `${PREFIX} 사출` })).toEqual(['plan9', 'noDue']);
  });

  it('issueWaiting 은 다른 조건 · 건수와 함께 걸리고, 거짓이면 거르지 않는다', async () => {
    expect(await names({ issueWaiting: true })).toEqual(['plan9']);
    expect(await names({ issueWaiting: true, progress: 'WAITING', sort: 'due' })).toEqual([]);
    expect(await names({ issueWaiting: true, waitingLotNo: '없는-LOT' })).toEqual([]);
    expect(await names({ issueWaiting: false })).toEqual(await names({}));
    expect((await list({ issueWaiting: true, withProgressCounts: true })).progressCounts).toMatchObject({ OPEN: 1, NOT_RECEIVED: 1 });

    // 끝난 지시서는 집은 줄이 남아 있어도 출고 대기가 아니다.
    await prisma.picking_order.update({ where: { picking_order_id: id.plan9 }, data: { status_code: 'CANCELLED' } });
    try {
      expect(await names({ issueWaiting: true })).toEqual([]);
    } finally {
      await prisma.picking_order.update({ where: { picking_order_id: id.plan9 }, data: { status_code: 'REGISTERED' } });
    }
  });

  it('정렬을 비우면 조건을 걸어도 지금 순서(긴급 먼저 · 나중에 만든 것 먼저)다', async () => {
    const before = await names({});
    expect(before).toEqual(['urgent12', 'shipment', 'cancelled', 'plan9', 'done15', 'due11', 'noDue', 'done8']);
    expect(await names({ q: PREFIX })).toEqual(before.filter((name) => name !== 'shipment'));
  });

  type Body = { items: { pickingOrderId: number }[]; page: { total: number }; progressCounts?: Record<string, number> };

  async function list(query: Record<string, unknown>): Promise<Body> {
    const res = await request(app.getHttpServer()).get('/api/logistics/picking-orders')
      .query({ warehouseId: Number(mat.warehouseId), size: 100, ...query }).set('Cookie', fx.cookie).expect(200);
    return res.body;
  }

  const nameOf = (pickingOrderId: number) => Object.keys(id).find((name) => id[name] === pickingOrderId);
  const namesOf = (body: Body) => body.items.map((row) => nameOf(row.pickingOrderId));
  const names = async (query: Record<string, unknown>) => namesOf(await list(query));

  async function order(name: string, items: ItemKey[], head: Head = {}, statusCode = 'REGISTERED'): Promise<void> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${name}`, status_code: statusCode, source_warehouse_id: mat.warehouseId,
        destination_location_id: prod.locationId, released_at: new Date(), ...head,
        ...(head.work_order_id === undefined ? { request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT' } : { request_type_code: 'WORK_ORDER' }),
        material_issue_request_line: {
          create: items.map((item, index) => ({ line_no: index + 1, item_id: fx.items[item], requested_qty: 10, uom_id: fx.ids.uom })),
        },
      },
    });
    await picking(name, 'MATERIAL_ISSUE_REQUEST', made.material_issue_request_id, statusCode);
  }

  async function picking(name: string, sourceType: string, sourceId: bigint, statusCode: string): Promise<void> {
    const row = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${++seq}`, source_document_type_code: sourceType, source_document_id: sourceId,
        warehouse_id: mat.warehouseId, status_code: statusCode, item_level: sourceType === 'MATERIAL_ISSUE_REQUEST',
      },
    });
    id[name] = Number(row.picking_order_id);
  }
});
