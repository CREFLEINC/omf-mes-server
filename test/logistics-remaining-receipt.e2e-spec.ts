/**
 * 덜 받은 출고의 나머지 수령(사용자 결정 2026-12-25 · omf-mes-client#2727) — 남은 양이 있는 동안 다시 받는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { MobileWorkCounts, TerminalWorkCountService } from '../src/app/terminal-work/terminal-work-count.service';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { PickingQueryService } from '../src/logistics/picking/picking-query.service';
import type { TerminalContext } from '../src/auth/terminal-context';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { beforeAlwaysOn } from './support/legacy-in-transit-issue';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `RMR${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';

describe('덜 받은 출고의 나머지 수령 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let PROD: Place;
  let MAT: Place;
  let lossRouteId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    await fx.department('D', [PROD.warehouseId]);
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-05', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    lossRouteId = await seedRoute(prisma, 'INVENTORY_ADJUSTMENT', [fx.ids.user]);
    for (const item of ['X', 'Y'] as const) {
      await fx.stock(MAT, item, 1000);
      await fx.manage(PROD.warehouseId, item, MAT.warehouseId);
    }
  });

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    const loss = { approval_type_code: 'INVENTORY_ADJUSTMENT', target_type_code: 'IN_TRANSIT_RESOLUTION' };
    await prisma.approval_step.deleteMany({ where: { approval_request: loss } });
    await prisma.approval_request.deleteMany({ where: loss });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    await fx.cleanup();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  async function ship(qty: number): Promise<number> {
    const res = await fx.create({ productionWarehouseId: PROD.warehouseId, lines: [{ item: 'X', qty, source: MAT.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number;
  }
  /** LOT 둘(X · Y)을 한 출고로 보낸다. */
  async function shipTwo(qty: number): Promise<number> {
    const res = await fx.create({ productionWarehouseId: PROD.warehouseId, lines: (['X', 'Y'] as const).map((item) => ({ item, qty, source: MAT.warehouseId })) }).expect(201);
    return sendLines(BigInt(res.body.requests[0].materialIssueRequestId), qty);
  }
  /** 요청 줄(`from` 째부터)을 저마다 `qty` 씩 한 출고로 보낸다. */
  async function sendLines(requestId: bigint, qty: number, from = 0): Promise<number> {
    const picked = [];
    for (const { material_issue_request_line_id } of await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId }, orderBy: { line_no: 'asc' }, skip: from })) {
      const line = await fx.pickingLineFor(material_issue_request_line_id);
      await prisma.picking_line.update({ where: { picking_line_id: line.picking_line_id }, data: { picked_qty: qty, planned_qty: qty } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: line.lot_id, location_id: line.location_id }, data: { picked_qty: { increment: qty } } });
      picked.push(line);
    }
    const [order] = await fx.pickings(requestId);
    const now = new Date().toISOString();
    const issued = await http().post('/api/logistics/goods-issues').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(order.picking_order_id),
      sourceWarehouseId: Number(order.warehouse_id), issuedAt: now, postImmediately: true, businessDate: DAY, occurredAt: now,
      lines: picked.map((line) => ({
        pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: qty,
        uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id),
      })),
    }).expect(201);
    return issued.body.goodsIssue.goodsIssueId as number;
  }
  const linesOf = async (goodsIssueId: number) =>
    (await http().get(`/api/logistics/goods-issues/${goodsIssueId}`).set('Cookie', fx.cookie).expect(200)).body.lines as Awaited<ReturnType<typeof lineOf>>[];
  /** 줄마다 [받은 양, 남은 양]. */
  const leftsOf = async (goodsIssueId: number) => (await linesOf(goodsIssueId)).map((line) => [line.receivedQty, line.remainingQty]);
  /** 그 자리의 줄 하나만 전량 싣는다. */
  async function onlyLine(goodsIssueId: number, index: number) {
    const { goodsIssueLineId, itemId, lotId, uomId, remainingQty } = (await linesOf(goodsIssueId))[index];
    const now = new Date().toISOString();
    return { businessDate: DAY, receivedAt: now, occurredAt: now, lines: [{ goodsIssueLineId, itemId, lotId, uomId, issuedQty: remainingQty, receivedQty: remainingQty }] };
  }
  /** 화면처럼 출고 상세를 먼저 읽는다. */
  async function lineOf(goodsIssueId: number) {
    const res = await http().get(`/api/logistics/goods-issues/${goodsIssueId}`).set('Cookie', fx.cookie).expect(200);
    return res.body.lines[0] as { goodsIssueLineId: number; itemId: number; lotId: number; uomId: number; issueQty: number; receivedQty: number; remainingQty: number };
  }
  const leftOf = async (goodsIssueId: number) => { const line = await lineOf(goodsIssueId); return [line.receivedQty, line.remainingQty]; };
  async function bodyOf(goodsIssueId: number, got: number, issuedQty?: number, businessDate = DAY) {
    const line = await lineOf(goodsIssueId);
    const expected = issuedQty ?? line.remainingQty;
    return {
      businessDate, receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
      lines: [{
        goodsIssueLineId: line.goodsIssueLineId, itemId: line.itemId, lotId: line.lotId, uomId: line.uomId,
        issuedQty: expected, receivedQty: got, ...(got === expected ? {} : { varianceReasonCode: 'MISPLACED' }),
      }],
    };
  }
  const web = (goodsIssueId: number, body: object) =>
    http().post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID()).send(body);
  const pda = async (goodsIssueId: number, body: object) =>
    http().post('/api/logistics/shopfloor-receipts').set('Cookie', fx.mobileCookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({ ...body, goodsIssueId, destinationLocationId: Number(await fx.systemLocation(PROD.warehouseId, 'PUTAWAY_STAGING')) });
  const bulk = async (goodsIssueId: number) =>
    (await http().post('/api/logistics/shopfloor-receipts:bulk').set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({ businessDate: DAY, receivedAt: new Date().toISOString(), goodsIssueIds: [goodsIssueId] }).expect(200)).body.results[0] as { outcome: string; message?: string };
  /** 그 출고 LOT 의 생산 창고 재고 — 이동 중 · 그 밖. */
  async function stockOf(goodsIssueId: number) {
    const { lotId } = await lineOf(goodsIssueId);
    const rows = await prisma.inventory_balance.findMany({ where: { warehouse_id: PROD.warehouseId, lot_id: lotId } });
    const sum = (moving: boolean) => rows.filter((r) => (r.inventory_status_code === 'IN_TRANSIT') === moving).reduce((n, r) => n + Number(r.on_hand_qty), 0);
    return { moving: sum(true), here: sum(false) };
  }
  async function resolve(goodsIssueId: number, qty: number, resolutionCode: 'LOST' | 'RETURN_TO_SENDER') {
    const { version_no } = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } });
    const res = await http().post('/api/logistics/warehouse-movements/differences:resolve')
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        documentTypeCode: 'GOODS_ISSUE', documentLineId: (await lineOf(goodsIssueId)).goodsIssueLineId, versionNo: version_no, resolutionCode, qty,
        reason: `${PREFIX} 처리`, businessDate: DAY, occurredAt: new Date().toISOString(),
      }).expect(201);
    return res.body.approvalRequestNo as string;
  }
  async function decide(approvalRequestNo: string, action: 'approve' | 'reject') {
    const { approval_request_id } = await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_no: approvalRequestNo } });
    const detail = await http().get(`/api/app/approval-requests/${approval_request_id}`).set('Cookie', fx.cookie).expect(200);
    await http().post(`/api/app/approval-requests/${approval_request_id}:${action}`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string).send(action === 'reject' ? { comment: '다시 확인' } : {}).expect(200);
  }
  const cancel = async (shopfloorReceiptId: number, status = 200) =>
    http().post(`/api/logistics/shopfloor-receipts/${shopfloorReceiptId}:cancel`).set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: 1, cancelReason: '잘못 받음' }).expect(status);

  it('아직 다 받지 않은 출고가 있는 요청만 목록에서 거른다 — 안 받음 · 덜 받음은 나오고, 출고 전 · 다 받음 · 모두 되돌림은 빠진다', async () => {
    const listed = async () => {
      const res = await http().get('/api/logistics/material-issue-requests').query({ hasUnreceivedIssue: true, destinationWarehouseId: Number(PROD.warehouseId), size: 100 })
        .set('Cookie', fx.replenishmentCookie).expect(200);
      return (res.body.items as { materialIssueRequestId: number }[]).map((row) => row.materialIssueRequestId);
    };
    const requestOf = async (goodsIssueId: number) => {
      const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } });
      return Number((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: issue.source_document_id } })).source_document_id);
    };
    const notIssued = (await fx.create({ productionWarehouseId: PROD.warehouseId, lines: [{ item: 'X', qty: 1 }] }).expect(201)).body.requests[0].materialIssueRequestId;
    const [returned, received] = [await ship(5), await ship(10)];
    const [returnedRequest, receivedRequest] = [await requestOf(returned), await requestOf(received)];
    expect(await listed()).toEqual([receivedRequest, returnedRequest]);

    await resolve(returned, 5, 'RETURN_TO_SENDER');
    await web(received, await bodyOf(received, 4)).expect(201);
    expect(await listed()).toEqual([receivedRequest]);

    await web(received, await bodyOf(received, 6)).expect(201);
    expect(await listed()).toEqual([]);
    expect(await prisma.material_issue_request.count({ where: { material_issue_request_id: notIssued, status_code: 'REGISTERED' } })).toBe(1);
  });

  it('⭐ 100 을 90 · 6 · 4 로 나눠 받는다 — 수령 세 장 · 받은 날마다 원장 · 생산 창고 100 · 이동 중 0 · 다 받은 뒤엔 거절', async () => {
    const id = await ship(100);
    const before = await stockOf(id);
    expect(await leftOf(id)).toEqual([0, 100]);

    const first = await web(id, await bodyOf(id, 90)).expect(201);
    expect(await leftOf(id)).toEqual([90, 10]);
    const second = (await pda(id, await bodyOf(id, 6, undefined, '2026-11-06')));
    expect(second.status).toBe(201);
    expect(second.body.lines[0]).toMatchObject({ issuedQty: 10, receivedQty: 6, varianceQty: 4 });
    const third = await web(id, await bodyOf(id, 4)).expect(201);

    expect(await leftOf(id)).toEqual([100, 0]);
    expect(await stockOf(id)).toEqual({ moving: before.moving - 100, here: before.here + 100 });
    const ids = [first, second, third].map((r) => r.body.shopfloorReceipt.shopfloorReceiptId as number);
    const lines = await prisma.shopfloor_receipt_line.findMany({
      where: { shopfloor_receipt_id: { in: ids } }, include: { inventory_transaction_line: true }, orderBy: { shopfloor_receipt_id: 'asc' },
    });
    expect(lines.map((l) => [Number(l.inventory_transaction_line?.qty), l.inventory_transaction_line?.business_date.toISOString().slice(0, 10)]))
      .toEqual([[90, DAY], [6, '2026-11-06'], [4, DAY]]);

    const detail = await http().get(`/api/logistics/goods-issues/${id}`).set('Cookie', fx.cookie).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/goods-issues/{goodsIssueId}');
    expect([validate(detail.body), validate.errors ?? []]).toEqual([true, []]);

    expect((await web(id, await bodyOf(id, 1, 1)).expect(409)).body.errors[0].code).toBe('ALREADY_RECEIVED');
    expect((await pda(id, await bodyOf(id, 1, 1))).body.errors).toEqual([expect.objectContaining({ field: 'goodsIssueId', code: 'STATE_LOCKED' })]);
  });

  it('⭐ 남은 양과 다른 issuedQty 는 400 — 옛 화면이 출고 수량으로 다시 보내도 두 번 들어가지 않는다', async () => {
    const id = await ship(20);
    await web(id, await bodyOf(id, 15)).expect(201);
    const stock = await stockOf(id);
    const again = await web(id, await bodyOf(id, 20, 20)).expect(400);
    expect(again.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].issuedQty', code: 'INVALID', message: expect.stringContaining('5') })]);
    expect((await web(id, await bodyOf(id, 0)).expect(400)).body.errors).toEqual([expect.objectContaining({ field: 'lines', code: 'RANGE' })]);
    expect(await stockOf(id)).toEqual(stock);
  });

  it('⭐ 두 사람이 같은 나머지를 동시에 받으면 하나만 된다', async () => {
    const id = await ship(20);
    await web(id, await bodyOf(id, 10)).expect(201);
    const body = await bodyOf(id, 4);
    const results = await Promise.all([1, 2, 3].map(() => web(id, body)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    expect(await leftOf(id)).toEqual([14, 6]);
  });

  it('⭐ 되돌린 양과 분실 결재를 기다리는 양은 받을 수 없다 — 반려하면 다시 받고, 승인하면 끝난다', async () => {
    const id = await ship(30);
    await web(id, await bodyOf(id, 20)).expect(201);
    await resolve(id, 3, 'RETURN_TO_SENDER');
    const first = await resolve(id, 5, 'LOST');
    expect(await leftOf(id)).toEqual([20, 2]);
    await web(id, await bodyOf(id, 7, 7)).expect(400);

    await decide(first, 'reject');
    expect(await leftOf(id)).toEqual([20, 7]);
    const last = await web(id, await bodyOf(id, 6)).expect(201);
    await decide(await resolve(id, 1, 'LOST'), 'approve');
    expect(await leftOf(id)).toEqual([26, 0]);
    expect((await web(id, await bodyOf(id, 1, 1)).expect(409)).body.errors[0].code).toBe('ALREADY_RECEIVED');
    // 나머지를 처리한 뒤에도 앞서 받은 수령은 취소할 수 있다 — 처리는 이동 중 재고만 뺐다.
    await cancel(last.body.shopfloorReceipt.shopfloorReceiptId);
    expect(await leftOf(id)).toEqual([20, 6]);
  });

  it('⭐ 첫 수령만 취소하면 그 양만 다시 남는다 — 둘째 수령도 이어서 취소할 수 있고, 받은 재고를 옮겼으면 막는다', async () => {
    const id = await ship(10);
    const first = await web(id, await bodyOf(id, 7)).expect(201);
    const second = await web(id, await bodyOf(id, 3)).expect(201);
    const stock = await stockOf(id);
    await cancel(first.body.shopfloorReceipt.shopfloorReceiptId);
    expect(await leftOf(id)).toEqual([3, 7]);
    expect(await stockOf(id)).toEqual({ moving: stock.moving + 7, here: stock.here - 7 });
    await cancel(second.body.shopfloorReceipt.shopfloorReceiptId);
    expect(await leftOf(id)).toEqual([0, 10]);

    const again = await web(id, await bodyOf(id, 6)).expect(201);
    const line = await prisma.shopfloor_receipt_line.findFirstOrThrow({
      where: { shopfloor_receipt_id: again.body.shopfloorReceipt.shopfloorReceiptId }, include: { inventory_transaction_line: true },
    });
    const at = line.inventory_transaction_line as NonNullable<typeof line.inventory_transaction_line>;
    const side = { warehouseId: Number(at.to_warehouse_id), qualityStatusCode: at.to_quality_status_code as string, inventoryStatusCode: at.to_inventory_status_code as string };
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: DAY, occurredAt: new Date(), transactionTypeCode: 'LOCATION_MOVE', transactionNo: `${PREFIX}-MV`, statusCode: 'POSTED', plantId: Number(fx.ids.p1),
      sourceDocumentTypeCode: 'LOCATION_MOVE', sourceDocumentId: 1, idempotencyKey: `${PREFIX}-MV`, createdBy: Number(fx.ids.user),
      lines: [{
        itemId: Number(at.item_id), lotId: Number(at.lot_id), qty: 1, uomId: Number(at.uom_id), ownershipTypeCode: at.ownership_type_code,
        from: { ...side, locationId: Number(at.to_location_id) }, to: { ...side, locationId: Number(PROD.locationId) },
      }],
    }));
    await cancel(again.body.shopfloorReceipt.shopfloorReceiptId, 409);
  });

  it('⭐ 서로 다른 LOT 을 실은 두 요청이 동시에 와도 둘 다 받고, 한 장만 취소하면 그 LOT 만 다시 남는다', async () => {
    const id = await shipTwo(10);
    const bodies = [await onlyLine(id, 0), await onlyLine(id, 1)];
    const receipts = await Promise.all(bodies.map((body) => pda(id, body)));
    expect(receipts.map((r) => r.status)).toEqual([201, 201]);
    expect(await leftsOf(id)).toEqual([[10, 0], [10, 0]]);

    await cancel(receipts[1].body.shopfloorReceipt.shopfloorReceiptId);
    expect(await leftsOf(id)).toEqual([[10, 0], [0, 10]]);
    await web(id, await onlyLine(id, 1)).expect(201);
    expect(await leftsOf(id)).toEqual([[10, 0], [10, 0]]);
  });

  it('⭐ 일괄 수령은 덜 받은 출고를 건드리지 않고, 받기 전에 일부를 되돌린 출고는 남은 양만 받는다', async () => {
    const partial = await ship(10);
    await web(partial, await bodyOf(partial, 8)).expect(201);
    expect((await bulk(partial)).outcome).toBe('ALREADY_RECEIVED');
    expect(await leftOf(partial)).toEqual([8, 2]);

    const returned = await ship(10);
    await resolve(returned, 4, 'RETURN_TO_SENDER');
    expect((await bulk(returned)).outcome).toBe('RECEIVED');
    expect(await leftOf(returned)).toEqual([6, 0]);

    const allReturned = await ship(5);
    await resolve(allReturned, 5, 'RETURN_TO_SENDER');
    expect(await bulk(allReturned)).toMatchObject({ outcome: 'FAILED', message: '받을 수량이 남지 않은 출고입니다.' });
  });

  describe('덜 받은 출고를 찾는다', () => {
    const issues = async (query: object) =>
      (await http().get('/api/logistics/goods-issues').query({ destinationWarehouseId: Number(PROD.warehouseId), size: 200, ...query }).set('Cookie', fx.cookie).expect(200))
        .body as { items: { goodsIssueId: number }[]; page: { total: number } };
    const arrivals = async (query: object = {}) =>
      (await http().get('/api/logistics/replenishment-requests/arrivals').query({ plantId: Number(fx.ids.p1), size: 100, ...query }).set('Cookie', fx.replenishmentCookie).expect(200))
        .body as { items: { goodsIssueId: number; materialIssueRequestId: number; lines: object[] }[]; page: { total: number } };
    const counts = async () =>
      (await app.get(TerminalWorkCountService).counts({ terminalTypeCode: 'MOBILE', plantId: fx.ids.p1, warehouseId: PROD.warehouseId } as TerminalContext)) as MobileWorkCounts;
    /** 세 곳(출고 목록 · 웹 도착 대기 · 단말 건수)이 모두 같은 출고를 덜 받은 것으로 본다. */
    async function partial(goodsIssueId: number): Promise<boolean> {
      const [list, web, count] = await Promise.all([issues({ partiallyReceivedOnly: true }), arrivals({ receiptState: 'PARTIAL' }), counts()]);
      const ids = list.items.map((i) => i.goodsIssueId).sort((a, b) => a - b);
      expect(web.items.map((i) => i.goodsIssueId).sort((a, b) => a - b)).toEqual(ids);
      expect([list.page.total, web.page.total, count.shopfloorReceiptPartial]).toEqual([ids.length, ids.length, ids.length]);
      expect(count.shopfloorReceipt).toBe((await issues({ awaitingShopfloorReceiptOnly: true })).page.total);
      return ids.includes(goodsIssueId);
    }
    const waiting = async (goodsIssueId: number) => (await arrivals()).items.some((i) => i.goodsIssueId === goodsIssueId);

    it('⭐ 첫 수령 전엔 입고 대기에만, 덜 받으면 나머지 받기에만 있고, 다 받으면 둘 다 빠진다 — 요청 상세 · 수불 상세도 같다', async () => {
      const id = await ship(10);
      expect([await waiting(id), await partial(id)]).toEqual([true, false]);
      await web(id, await bodyOf(id, 7)).expect(201);
      expect([await waiting(id), await partial(id)]).toEqual([false, true]);

      const body = await arrivals({ receiptState: 'PARTIAL' });
      const row = body.items.find((i) => i.goodsIssueId === id) as (typeof body.items)[number];
      expect(row.lines).toEqual([expect.objectContaining({ issueQty: 10, receivedQty: 7, remainingQty: 3 })]);
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/replenishment-requests/arrivals');
      expect([validate(body), validate.errors ?? []]).toEqual([true, []]);
      const requested = async () =>
        (await http().get(`/api/logistics/material-issue-requests/${row.materialIssueRequestId}`).set('Cookie', fx.replenishmentCookie).expect(200)).body.materialIssueRequest.goodsIssues;
      expect(await requested()).toEqual([expect.objectContaining({ received: true, partiallyReceived: true })]);

      await web(id, await bodyOf(id, 3)).expect(201);
      expect([await waiting(id), await partial(id)]).toEqual([false, false]);
      expect(await requested()).toEqual([expect.objectContaining({ received: true, partiallyReceived: false })]);

      const { goodsIssueLineId } = await lineOf(id);
      const movements = () => http().get(`/api/logistics/warehouse-movements/${Number(fx.items.X)}`)
        .query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: DAY }).set('Cookie', fx.replenishmentCookie).expect(200);
      const movement = await movements();
      const documentOf = (res: typeof movement) => res.body.documents.find((d: { documentLineId: number }) => d.documentLineId === goodsIssueLineId);
      const document = documentOf(movement);
      expect(document).toMatchObject({ receivedQty: 10, shopfloorReceipts: [{ receivedQty: 7, versionNo: expect.any(Number) }, { receivedQty: 3 }] });
      expect(document.shopfloorReceiptId).toBe(document.shopfloorReceipts[1].shopfloorReceiptId);
      const movementOk = contractValidator('logistics-01자재창고.json', 'GET /logistics/warehouse-movements/{itemId}');
      expect([movementOk(movement.body), movementOk.errors ?? []]).toEqual([true, []]);

      await cancel(document.shopfloorReceipts[0].shopfloorReceiptId);
      expect(documentOf(await movements())).toMatchObject({ receivedQty: 3, shopfloorReceipts: [document.shopfloorReceipts[1]] });
      expect(await partial(id)).toBe(true);
    });

    it('⭐ 확인한 LOT 만 받으면 싣지 않은 LOT 은 차이가 아니라 이동 중으로 남고, 나머지 받기에 나온다', async () => {
      const id = await shipTwo(10);
      const first = await pda(id, await onlyLine(id, 0));
      expect([first.status, first.body.lines?.length]).toEqual([201, 1]);
      expect(await leftsOf(id)).toEqual([[10, 0], [0, 10]]);
      expect([await waiting(id), await partial(id)]).toEqual([false, true]);

      const unsent = (await linesOf(id))[1];
      const movement = await http().get(`/api/logistics/warehouse-movements/${unsent.itemId}`)
        .query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: DAY }).set('Cookie', fx.replenishmentCookie).expect(200);
      // 보낸 날이 지난 이동 중은 LATE 다.
      expect(movement.body.documents.find((d: { documentLineId: number }) => d.documentLineId === unsent.goodsIssueLineId))
        .toMatchObject({ statusCode: 'LATE', receivedQty: null, shopfloorReceipts: [] });

      await web(id, await onlyLine(id, 1)).expect(201);
      expect([await waiting(id), await partial(id)]).toEqual([false, false]);
    });

    it('⭐ 나머지를 분실로 올리면 빠지고, 반려하면 다시 나온다', async () => {
      const id = await ship(10);
      await web(id, await bodyOf(id, 7)).expect(201);
      const lost = await resolve(id, 3, 'LOST');
      expect(await partial(id)).toBe(false);
      await decide(lost, 'reject');
      expect(await partial(id)).toBe(true);
    });
  });

  describe('피킹 요청마다 한 줄로 보는 자재 입고', () => {
    const orderOf = async (goodsIssueId: number) =>
      Number((await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).source_document_id);
    /** [입고를 마친 품목 수, 출고를 마친 품목 수] */
    async function done(pickingOrderId: number): Promise<number[]> {
      const { pickingOrder } = (await http().get(`/api/logistics/picking-orders/${pickingOrderId}`).set('Cookie', fx.cookie).expect(200)).body;
      return [pickingOrder.receivedItemCount, pickingOrder.issuedItemCount];
    }
    /** 받을 출고가 남은 지시서 — 창고 있는 PDA · 없는 PDA 모두 목록과 홈 건수가 같다. */
    async function waiting(pickingOrderId: number): Promise<boolean> {
      const listed: boolean[] = [];
      for (const warehouseId of [PROD.warehouseId, null]) {
        const scope = { plantId: fx.ids.p1, warehouseId };
        const query = { shopfloorReceiptWaiting: 'true', size: 200, ...(warehouseId === null ? {} : { toWarehouseId: Number(warehouseId) }) };
        const list = await app.get(PickingQueryService).list(query, scope);
        const counts = (await app.get(TerminalWorkCountService).counts({ terminalTypeCode: 'MOBILE', ...scope } as TerminalContext)) as MobileWorkCounts;
        expect([list.page.total, counts.shopfloorReceiptOrder]).toEqual([list.items.length, list.items.length]);
        listed.push(list.items.some((row) => row.pickingOrderId === pickingOrderId));
      }
      expect(listed[0]).toBe(listed[1]);
      return listed[0];
    }

    it('⭐ 한 품목을 출고 두 장으로 보내면 둘 다 다 받아야 센다 — 나온 것을 다 받으면 목록에서 빠지고, 새로 출고하거나 입고를 취소하면 다시 나온다', async () => {
      const res = await fx.create({ productionWarehouseId: PROD.warehouseId, lines: [{ item: 'X', qty: 10, source: MAT.warehouseId }] }).expect(201);
      const requestId = BigInt(res.body.requests[0].materialIssueRequestId);
      await fx.pick(requestId, 10);
      const first = (await fx.issue(requestId, 4)).body.goodsIssue.goodsIssueId as number;
      const order = await orderOf(first);
      expect([await done(order), await waiting(order)]).toEqual([[0, 0], true]);
      await web(first, await bodyOf(first, 4)).expect(201);
      expect([await done(order), await waiting(order)]).toEqual([[0, 0], false]);

      const second = (await fx.issue(requestId, 6)).body.goodsIssue.goodsIssueId as number;
      expect([await done(order), await waiting(order)]).toEqual([[0, 1], true]);
      await web(second, await bodyOf(second, 5)).expect(201);
      expect([await done(order), await waiting(order)]).toEqual([[0, 1], true]);
      const last = await web(second, await bodyOf(second, 1)).expect(201);
      expect([await done(order), await waiting(order)]).toEqual([[1, 1], false]);

      await cancel(last.body.shopfloorReceipt.shopfloorReceiptId);
      expect([await done(order), await waiting(order)]).toEqual([[0, 1], true]);
    });

    it('LOT 일부만 받으면 받은 품목만 세고, 추가 지시서가 있어도 출고를 마친 품목 수를 넘지 않는다', async () => {
      const id = await shipTwo(10);
      const order = await orderOf(id);
      await web(id, await onlyLine(id, 0)).expect(201);
      expect([await done(order), await waiting(order)]).toEqual([[1, 2], true]);

      const { picking_order_id: _id, picking_order_no: no, ...head } = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } });
      const extra = await prisma.picking_order.create({ data: { ...head, picking_order_no: `${no}-2` } });
      for (const each of [order, Number(extra.picking_order_id)]) {
        const [received, issued] = await done(each);
        expect(received).toBeLessThanOrEqual(issued);
      }
      expect(await waiting(Number(extra.picking_order_id))).toBe(false);
    });

    it('모두 되돌린 출고만 있으면 받을 것이 없어 목록에서 빠진다', async () => {
      const id = await ship(5);
      const order = await orderOf(id);
      expect(await waiting(order)).toBe(true);
      await resolve(id, 5, 'RETURN_TO_SENDER');
      expect([await done(order), await waiting(order)]).toEqual([[1, 1], false]);
    });

    /** [보낸 만큼 다 받은 품목 수, 보낸 품목 수, 요청 품목 수] */
    async function sent(pickingOrderId: number): Promise<number[]> {
      const { pickingOrder } = (await http().get(`/api/logistics/picking-orders/${pickingOrderId}`).set('Cookie', fx.cookie).expect(200)).body;
      return [pickingOrder.sentReceivedItemCount, pickingOrder.sentItemCount, pickingOrder.itemCount];
    }
    /** 기간 안에 입고한 지시서인가 — 창고 있는 PDA · 없는 PDA 가 같다. */
    async function receivedIn(pickingOrderId: number, shopfloorReceivedFrom: string, shopfloorReceivedTo = shopfloorReceivedFrom): Promise<boolean> {
      const listed = await Promise.all([PROD.warehouseId, null].map(async (warehouseId) => {
        const query = { shopfloorReceivedFrom, shopfloorReceivedTo, size: 200, ...(warehouseId === null ? {} : { toWarehouseId: Number(warehouseId) }) };
        const list = await app.get(PickingQueryService).list(query, { plantId: fx.ids.p1, warehouseId });
        return list.items.some((row) => row.pickingOrderId === pickingOrderId);
      }));
      expect(listed[0]).toBe(listed[1]);
      return listed[0];
    }
    const dayAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

    it('⭐ 진척은 일부라도 보낸 품목 가운데 보낸 만큼 다 받은 품목이다 — 더 보내거나 입고를 취소하면 줄고, 다 받아도 기간 조회에는 남는다', async () => {
      const res = await fx.create({ productionWarehouseId: PROD.warehouseId, lines: (['X', 'Y'] as const).map((item) => ({ item, qty: 10, source: MAT.warehouseId })) }).expect(201);
      const requestId = BigInt(res.body.requests[0].materialIssueRequestId);
      await fx.pick(requestId, 8);
      const first = (await fx.issue(requestId, 4)).body.goodsIssue.goodsIssueId as number;
      const order = await orderOf(first);
      const received = () => receivedIn(order, dayAgo(1), dayAgo(-1));
      expect([await sent(order), await waiting(order), await received()]).toEqual([[0, 1, 2], true, false]);
      const receipts = [await web(first, await bodyOf(first, 4)).expect(201)];
      expect([await sent(order), await waiting(order), await received()]).toEqual([[1, 1, 2], false, true]);

      const more = (await fx.issue(requestId, 4)).body.goodsIssue.goodsIssueId as number;
      expect([await sent(order), await waiting(order), await received()]).toEqual([[0, 1, 2], true, true]);
      receipts.push(await web(more, await bodyOf(more, 4)).expect(201));
      await sendLines(requestId, 3, 1);
      expect([await sent(order), await waiting(order), await received()]).toEqual([[1, 2, 2], true, true]);

      await cancel(receipts[1].body.shopfloorReceipt.shopfloorReceiptId);
      expect([await sent(order), await received()]).toEqual([[0, 2, 2], true]);
      await cancel(receipts[0].body.shopfloorReceipt.shopfloorReceiptId);
      expect([await sent(order), await received()]).toEqual([[0, 2, 2], false]);
    });

    it('입고한 날은 공장 현지 날짜로 자르고, 기간이 잘못되면 400 이다', async () => {
      const id = await ship(5);
      const order = await orderOf(id);
      const receipt = await web(id, await bodyOf(id, 5)).expect(201);
      const shopfloor_receipt_id = receipt.body.shopfloorReceipt.shopfloorReceiptId;
      // 하노이 11-06 00:30 · 23:30
      for (const received_at of ['2026-11-05T17:30:00Z', '2026-11-06T16:30:00Z']) {
        await prisma.shopfloor_receipt.update({ where: { shopfloor_receipt_id }, data: { received_at } });
        expect([await receivedIn(order, '2026-11-05'), await receivedIn(order, '2026-11-06'), await receivedIn(order, '2026-11-07')]).toEqual([false, true, false]);
      }

      const status = async (query: object) => (await http().get('/api/logistics/picking-orders').query(query).set('Cookie', fx.cookie)).status;
      expect(await Promise.all([
        status({ shopfloorReceivedFrom: '2026-11-01', shopfloorReceivedTo: '2026-12-01' }),
        status({ shopfloorReceivedFrom: '2026-11-01', shopfloorReceivedTo: '2026-12-02' }),
        status({ shopfloorReceivedFrom: '2026-11-02', shopfloorReceivedTo: '2026-11-01' }),
        status({ shopfloorReceivedFrom: '2026-11-01' }), status({ shopfloorReceivedTo: '2026-11-01' }),
      ])).toEqual([200, 400, 400, 400, 400]);
    });

    it('이동 중으로 보내지 않은 출고도 받기 전이면 목록에 나온다', async () => {
      const id = await beforeAlwaysOn(prisma, MAT.warehouseId, () => ship(10));
      const order = await orderOf(id);
      expect([await done(order), await waiting(order)]).toEqual([[0, 1], true]);
      await web(id, await bodyOf(id, 10)).expect(201);
      expect([await done(order), await waiting(order)]).toEqual([[1, 1], false]);
    });
  });

  it('이동 중 재고를 쓰기 전에 확정한 출고는 지금처럼 한 번만 받는다', async () => {
    const id = await beforeAlwaysOn(prisma, MAT.warehouseId, () => ship(10));
    await web(id, await bodyOf(id, 8)).expect(201);
    expect(await leftOf(id)).toEqual([8, 0]);
    const list = await http().get('/api/logistics/goods-issues').query({ partiallyReceivedOnly: true, size: 200 }).set('Cookie', fx.cookie).expect(200);
    expect(list.body.items.map((i: { goodsIssueId: number }) => i.goodsIssueId)).not.toContain(id);
    expect((await web(id, await bodyOf(id, 2, 2)).expect(409)).body.errors[0].code).toBe('ALREADY_RECEIVED');
  });
});
