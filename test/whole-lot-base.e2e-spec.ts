/**
 * 피처 021 생산 창고 LOT 통째 출고 — 표시·통째 추천·지금 오퍼레이션 막기·응답 칸(omf-all-around#374 · S1).
 * quickstart Q1·Q17·Q18, US1-1·US1-3·US1-4, FR-001·FR-002, K-1, D-2·D-3.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLB${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 표시·추천 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  const issueBody = (order: { picking_order_id: bigint; warehouse_id: bigint }, line: { picking_line_id: bigint; item_id: bigint; lot_id: bigint; uom_id: bigint; location_id: bigint }, qty: number) => ({
    issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(order.picking_order_id),
    sourceWarehouseId: Number(order.warehouse_id), issuedAt: new Date().toISOString(), postImmediately: true,
    businessDate: fx.today, occurredAt: new Date().toISOString(),
    lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: qty, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
  });

  it('Q1·US1-1 배포 → 줄 없는 통째 지시서 · 위치 안내 A 100 · B 100 · 요청 150 · 출고 예정 200 · 초과 50 — W-02-11 은 집기 전 요청만큼', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');
    const { request, order, orderId } = await fx.released(s.lineId, 'X50', 3);

    expect(request.whole_lot).toBe(true);
    expect(request.material_issue_request_line.map((line) => [line.whole_lot, line.requested_qty.toNumber()])).toEqual([[true, 150]]);
    // 추천 줄을 만들지 않는다 — 무엇을 집을지는 찍을 때 정해진다(품목 단위 피킹 1단계 ③).
    expect([order.whole_lot, order.picking_line]).toEqual([true, []]);

    const detail = await fx.detail(orderId).expect(200);
    expect(detail.body.pickingOrder).toMatchObject({ wholeLot: true, warehouseName: `${s.code}-PW`, stockAvailable: true });
    expect(detail.body.lines).toEqual([]);
    expect(detail.body.items).toEqual([expect.objectContaining({
      itemId: Number(fx.items.X), requestedQty: 150, pickedQty: 0, remainingQty: 150, plannedIssueQty: 200, excessQty: 50, fullyPicked: false,
      locations: [expect.objectContaining({ locationId: Number(s.l1.locationId), qty: 100 }), expect.objectContaining({ locationId: Number(s.l2.locationId), qty: 100 })],
    })]);

    // W-02-11 상세(FR-021) — 집기 전 출고 예정은 창고에서 나갈 양(요청), LOT 줄은 없다.
    const web = await fx.http().get(`/api/logistics/material-issue-requests/${request.material_issue_request_id}`).set('Cookie', fx.cookie).expect(200);
    expect(web.body.materialIssueRequest.wholeLot).toBe(true);
    expect(web.body.lines[0]).toMatchObject({ requestedQty: 150, plannedIssueQty: 150, excessQty: 0, lots: [] });
  });

  it('US1-3 요청이 LOT 합과 같으면 다음 LOT 을 잡지 않고 초과 0', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    await fx.lot(s.l1, 'X', 100, '2026-10-02T00:00:00Z');
    await fx.lot(s.l2, 'X', 100, '2026-10-03T00:00:00Z');
    const { orderId } = await fx.released(s.lineId, 'X50', 4);

    const detail = await fx.detail(orderId).expect(200);
    expect(detail.body.items[0]).toMatchObject({ requestedQty: 200, plannedIssueQty: 200, excessQty: 0 });
    expect(detail.body.items[0].locations.map((l: { locationId: number; qty: number }) => [l.locationId, l.qty])).toEqual([[Number(s.l1.locationId), 200]]);
  });

  it('R-3 같은 LOT 이 위치 둘에 있으면 위치 안내도 위치마다 — LOT 통째', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 30);
    await fx.more(a.lotId, s.l2, 'X', 20);
    const { orderId } = await fx.released(s.lineId, 'X20');
    const detail = await fx.detail(orderId).expect(200);
    expect(detail.body.items[0].locations.map((l: { locationId: number; qty: number }) => [l.locationId, l.qty]))
      .toEqual([[Number(s.l1.locationId), 30], [Number(s.l2.locationId), 20]]);
  });

  it('줄이 없는 통째 지시서도 wholeLot 목록에 나오고 LOT 스캔으로 집힌다 — 통째는 지시서 머리가 정한다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    const { orderId } = await fx.released(s.lineId, 'X50');
    expect(await fx.lines(orderId)).toEqual([]);

    const ids = (res: { body: { items: { pickingOrderId: number }[] } }) => res.body.items.map((row) => row.pickingOrderId);
    expect(ids(await fx.orders({ wholeLot: 'true', warehouseId: Number(s.wh), statusCode: 'REGISTERED' }).expect(200))).toEqual([orderId]);
    expect(ids(await fx.orders({ wholeLot: 'false', warehouseId: Number(s.wh), statusCode: 'REGISTERED' }).expect(200))).toEqual([]);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    expect((await fx.lines(orderId)).map((line) => [line.lot_id, line.picked_qty.toNumber()])).toEqual([[a.lotId, 100]]);
  });

  it('재고 없이 배포해도 통째 지시서가 줄 없이 한 장 생기고 알림은 아직 없다 — W/O 를 취소하면 그 지시서도 취소된다', async () => {
    const s = await fx.scene();
    const { workOrderId, order, orderId } = await fx.released(s.lineId, 'X20');
    expect([order.status_code, order.whole_lot, order.picking_line]).toEqual(['REGISTERED', true, []]);
    expect((await fx.detail(orderId).expect(200)).body.pickingOrder.stockAvailable).toBe(false);
    expect(await prisma.notification_event.count({ where: { aggregate_type_code: 'PICKING_ORDER', aggregate_id: BigInt(orderId) } })).toBe(0);

    const canceller = await fx.account('WC', ['W-02-06']);
    const { version_no: versionNo } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', canceller).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(versionNo)).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);
    expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: BigInt(orderId) } })).status_code).toBe('CANCELLED');
  });

  it('줄이 없는 통째 지시서도 wholeLot 목록에 나오고 LOT 스캔으로 집힌다 — 통째는 지시서 머리가 정한다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    const { orderId } = await fx.released(s.lineId, 'X50');
    // 품목 단위 피킹(1단계 ③)은 추천 줄을 만들지 않는다 — 그 모양을 미리 만든다.
    await prisma.picking_line.deleteMany({ where: { picking_order_id: BigInt(orderId) } });

    const ids = (res: { body: { items: { pickingOrderId: number }[] } }) => res.body.items.map((row) => row.pickingOrderId);
    expect(ids(await fx.orders({ wholeLot: 'true', warehouseId: Number(s.wh), statusCode: 'REGISTERED' }).expect(200))).toEqual([orderId]);
    expect(ids(await fx.orders({ wholeLot: 'false', warehouseId: Number(s.wh), statusCode: 'REGISTERED' }).expect(200))).toEqual([]);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    expect((await fx.lines(orderId)).map((line) => [line.lot_id, line.picked_qty.toNumber()])).toEqual([[a.lotId, 100]]);
  });

  it('K-1 W-02-10 의 W/O 요청도 생산 창고 출발이면 wholeLot', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 100);
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: s.lineId, operation: 'X20', productionDate: fx.today });
    const made = await fx.http().post('/api/logistics/material-issue-requests').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ businessDate: fx.today, occurredAt: new Date().toISOString(), workOrderId: Number(workOrderId), reasonCode: 'SHORTAGE_SUPPLEMENT',
        lines: [{ itemId: Number(fx.items.X), requestedQty: 10, uomId: Number(fx.ids.uom) }] })
      .expect(201);
    expect(made.body.materialIssueRequest.wholeLot).toBe(true);
    const [order] = await fx.pickings(BigInt(made.body.materialIssueRequest.materialIssueRequestId));
    expect([order.whole_lot, order.picking_line]).toEqual([true, []]);
  });

  it('Q17·US1-4 보충 지시는 wholeLot=false · 품목 단위(LOT 을 미리 정하지 않음) · 일부 출고는 분할 LOT', async () => {
    const s = await fx.scene();
    const mat = await fx.warehouse(fx.ids.p1, `${s.code}-MAT`);
    const lot = await fx.lot(mat, 'Y', 100);
    await fx.manage(s.wh, 'Y', mat.warehouseId);
    const made = await fx.create({ productionWarehouseId: s.wh, lines: [{ item: 'Y', qty: 30, source: mat.warehouseId }] }).expect(201);
    const requestId = BigInt(made.body.requests[0].materialIssueRequestId);
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
    expect([row.whole_lot, row.material_issue_request_line[0].whole_lot]).toEqual([false, false]);
    const [order] = await fx.pickings(requestId);
    expect([order.item_level, order.picking_line]).toEqual([true, []]);
    const list = await fx.orders({ statusCode: 'REGISTERED', wholeLot: 'false' }).expect(200);
    expect(list.body.items.find((item: { pickingOrderId: number }) => item.pickingOrderId === Number(order.picking_order_id))).toMatchObject({ wholeLot: false });

    await fx.pick(requestId, 30);
    await fx.issue(requestId, 30);
    const issued = await prisma.goods_issue_line.findFirstOrThrow({ where: { picking_line: { picking_order_id: order.picking_order_id } } });
    expect(issued.lot_id).not.toBe(lot.lotId);
  });

  it('Q18·FR-002 배포 전 요청(whole_lot=false)은 지금 흐름 그대로 — :pick 일부·goods-issues·분할', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    const { request, workOrderId } = await fx.released(s.lineId, 'X50');
    await prisma.material_issue_request.update({ where: { material_issue_request_id: request.material_issue_request_id }, data: { whole_lot: false } });
    await prisma.material_issue_request_line.updateMany({ where: { material_issue_request_id: request.material_issue_request_id }, data: { whole_lot: false } });
    await prisma.picking_order.updateMany({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: request.material_issue_request_id }, data: { whole_lot: false } });
    const [order] = await fx.pickings(request.material_issue_request_id);
    // 옛 지시서는 배정이 줄을 만들었다 — 그 모양을 만든다.
    const requestLine = request.material_issue_request_line[0];
    const line = await prisma.picking_line.create({
      data: {
        picking_order_id: order.picking_order_id, line_no: 1, item_id: fx.items.X, lot_id: a.lotId, location_id: s.l1.locationId, planned_qty: 100,
        uom_id: requestLine.uom_id, status_code: 'REGISTERED', material_issue_request_line_id: requestLine.material_issue_request_line_id,
      },
    });

    const detail = await fx.detail(Number(order.picking_order_id)).expect(200);
    expect(detail.body.pickingOrder.wholeLot).toBe(false);
    // 줄 피킹 지시서도 품목 요약을 싣는다(창고 POP P-06-05 · 사용자 결정 2026-12-25) — 위치 안내와 완료 기록은 통째 지시서만이다.
    expect(detail.body.items).toEqual([expect.objectContaining({ itemId: Number(fx.items.X), requestedQty: 50, pickedQty: 0, plannedIssueQty: 100, locations: [] })]);
    expect(detail.body.completion).toBeUndefined();
    const picked = await fx.as(fx.http().post(`/api/logistics/picking-orders/${order.picking_order_id}/lines/${line.picking_line_id}:pick`).set('Idempotency-Key', randomUUID()), fx.pda)
      .send({ pickedQty: 40, lotId: Number(a.lotId), businessDate: fx.today, occurredAt: new Date().toISOString() }).expect(200);
    await fx.as(fx.http().post('/api/logistics/goods-issues').set('Idempotency-Key', randomUUID()), fx.pda).send(issueBody(order, { ...line, lot_id: BigInt(picked.body.pickedLots[0].lotId) }, 40)).expect(201);
    const issued = await prisma.goods_issue_line.findFirstOrThrow({ where: { picking_line_id: line.picking_line_id } });
    expect(issued.lot_id).not.toBe(a.lotId);
    expect(workOrderId).toBeDefined();
  });

  it('FR-001 생산 창고가 없는 공장의 W/O 출고는 wholeLot=false · 지금 배정', async () => {
    const plantId = await fx.plant('P9', 'Asia/Ho_Chi_Minh');
    const mat = await fx.warehouse(plantId, 'P9-MAT', 'MATERIAL');
    await fx.stock(mat, 'X', 100);
    const lineId = await fx.line('P9', 'P9-L', null);
    const workOrderId = await fx.workOrder({ plantKey: 'P9', lineId, operation: 'X20', productionDate: fx.today });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);
    expect(row.whole_lot).toBe(false);
    const [order] = await fx.pickings(row.material_issue_request_id);
    expect(order.picking_line.map((line) => line.planned_qty.toNumber())).toEqual([20]);
  });

  it('D-2·D-3 통째 지시서의 :pick 과 POST goods-issues 는 409 STATE_LOCKED', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    const { order, orderId } = await fx.released(s.lineId, 'X20');
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const [line] = await fx.lines(orderId);
    const pick = await fx.as(fx.http().post(`/api/logistics/picking-orders/${orderId}/lines/${line.picking_line_id}:pick`).set('Idempotency-Key', randomUUID()), fx.pda)
      .send({ pickedQty: 100, lotId: Number(a.lotId), businessDate: fx.today, occurredAt: new Date().toISOString() }).expect(409);
    expect(pick.body).toMatchObject({ code: 'STATE_LOCKED' });
    const issue = await fx.as(fx.http().post('/api/logistics/goods-issues').set('Idempotency-Key', randomUUID()), fx.pda).send(issueBody(order, line, 100)).expect(409);
    expect(issue.body).toMatchObject({ code: 'STATE_LOCKED' });
    // 막힌 두 호출은 잔액을 건드리지 않았다 — LOT 스캔이 집은 100 그대로.
    expect((await fx.balance(a.lotId))[0].picked_qty.toNumber()).toBe(100);
  });

  it('FR-020 목록 wholeLot=true / false 로 나뉘고 출발 창고 이름이 실린다', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 100);
    const { orderId } = await fx.released(s.lineId, 'X20');
    const whole = await fx.orders({ statusCode: 'REGISTERED', wholeLot: 'true', warehouseId: Number(s.wh) }).expect(200);
    expect(whole.body.items.map((item: { pickingOrderId: number }) => item.pickingOrderId)).toEqual([orderId]);
    expect(whole.body.items[0]).toMatchObject({
      wholeLot: true, warehouseId: Number(s.wh), warehouseName: `${s.code}-PW`, workOrderNo: expect.any(String), issueWorkDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), itemCount: 1, pickedLotCount: 0,
    });
    const rest = await fx.orders({ statusCode: 'REGISTERED', wholeLot: 'false', warehouseId: Number(s.wh) }).expect(200);
    expect(rest.body.items).toEqual([]);
    await fx.orders({ wholeLot: 'maybe' }).expect(400);
  });
});
