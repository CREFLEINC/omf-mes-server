/**
 * 이동 중 목록(A6 · 사용자 결정 2026-12-20 · 2026-12-21) — 보충 출고 · 재고 이동의 받지 않은 양을 전표 줄마다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { IF_MAT_MOVE, IF_OTHER_ISSUE } from '../src/core/outbox';
import { OutboundMessage } from '../src/integration/erp/outbound-builder';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `ITL${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';

interface Line {
  documentTypeCode: string;
  documentId: number;
  documentLineId: number;
  documentNo: string;
  directionCode: string;
  businessDate: string;
  fromWarehouseId: number;
  toWarehouseId: number;
  itemId: number;
  lotId: number;
  sentQty: number;
  receivedQty: number | null;
  inTransitQty: number;
  pendingResolutionQty: number;
  lateDays: number;
  versionNo: number;
}

describe('이동 중 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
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
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    w.GEN = await fx.warehouse(fx.ids.p1, 'GEN');
    await fx.department('D', [w.PROD.warehouseId]);
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-07', 'M-01-10', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: true, effective_from: new Date('2026-01-01') },
    });
    // 파손·분실은 재고 조정과 같은 결재선(공통본)이다 — 승인은 상속한 사용자가 한다.
    lossRouteId = await seedRoute(prisma, 'INVENTORY_ADJUSTMENT', [fx.ids.user]);
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(w.MAT, item, 100);
    await fx.stock(w.PROD, 'Y', 30);
    await fx.stock(w.GEN, 'Z', 30);
  });

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    const loss = { approval_type_code: 'INVENTORY_ADJUSTMENT', target_type_code: 'IN_TRANSIT_RESOLUTION' };
    await prisma.approval_step.deleteMany({ where: { approval_request: loss } });
    await prisma.approval_request.deleteMany({ where: loss });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    const transfer = { stock_transfer: { stock_transfer_no: { not: '' }, from_warehouse_id: { in: [w.PROD.warehouseId, w.GEN.warehouseId] } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  const list = async (query: Record<string, unknown> = {}, cookie = fx.cookie, status = 200) =>
    (await request(app.getHttpServer()).get('/api/inventory/in-transit').query({ plantId: Number(fx.ids.p1), ...query })
      .set('Cookie', cookie).expect(status)).body as { items: Line[]; page: { total: number } } & { errors?: unknown[] };
  const lineOf = async (documentId: number) => (await list({ size: 200 })).items.filter((l) => l.documentId === documentId);

  /** 보충 요청 → 피킹 → 이동 중 출고. 출고 id. */
  async function ship(item: ItemKey, qty: number): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, w.MAT.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: w.MAT.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number;
  }
  async function receive(goodsIssueId: number, got: number): Promise<number> {
    const [issued] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId } });
    const res = await request(app.getHttpServer())
      .post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        businessDate: DAY, receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: [{
          goodsIssueLineId: Number(issued.goods_issue_line_id), itemId: Number(issued.item_id), lotId: Number(issued.lot_id), uomId: Number(issued.uom_id),
          issuedQty: issued.issue_qty.toNumber(), receivedQty: got, ...(got === issued.issue_qty.toNumber() ? {} : { varianceReasonCode: 'DAMAGED_IN_TRANSIT' }),
        }],
      })
      .expect(201);
    return res.body.shopfloorReceipt.shopfloorReceiptId as number;
  }
  async function transfer(from: Place, to: Place, item: ItemKey, qty: number): Promise<{ id: number; lineId: number }> {
    const balance = await prisma.inventory_balance.findFirstOrThrow({
      where: { warehouse_id: from.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE', on_hand_qty: { gte: qty } },
    });
    const res = await request(app.getHttpServer())
      .post('/api/logistics/stock-transfers')
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(from.warehouseId), toWarehouseId: Number(to.warehouseId), businessDate: DAY, occurredAt: new Date().toISOString(),
        lines: [{ itemId: Number(fx.items[item]), lotId: Number(balance.lot_id), requestedQty: qty, uomId: Number(balance.uom_id), fromLocationId: Number(balance.location_id), toLocationId: Number(to.locationId) }],
      })
      .expect(201);
    return { id: res.body.stockTransfer.stockTransferId, lineId: res.body.lines[0].stockTransferLineId };
  }
  const arrive = (id: number, lineId: number, receivedQty: number) =>
    request(app.getHttpServer())
      .post(`/api/logistics/stock-transfers/${id}:arrive`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: [{ stockTransferLineId: lineId, receivedQty }] })
      .expect(200);

  it('⭐ 이동 중 출고는 한 줄이고 덜 받으면 남은 양만, 다 받으면 빠진다 — 응답은 계약을 지킨다', async () => {
    const id = await ship('X', 10);
    const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    const [sent] = await lineOf(id);
    expect(sent).toMatchObject({
      documentTypeCode: 'GOODS_ISSUE', documentNo: issue.goods_issue_no, directionCode: 'ISSUE', businessDate: DAY,
      fromWarehouseId: Number(w.MAT.warehouseId), toWarehouseId: Number(w.PROD.warehouseId), itemId: Number(fx.items.X),
      sentQty: 10, receivedQty: null, inTransitQty: 10, pendingResolutionQty: 0, versionNo: issue.version_no,
    });
    // 보낸 업무일(2026-11-05 목)의 다음 근무일(11-06 금)이 한참 지났다.
    expect(sent.lateDays).toBeGreaterThan(20);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /inventory/in-transit');
    expect(validate(await list())).toBe(true);
    expect(validate.errors ?? []).toEqual([]);

    await receive(id, 4);
    expect((await lineOf(id)).map((l) => [l.receivedQty, l.inTransitQty])).toEqual([[4, 6]]);
  });

  it('⭐ 수령을 취소하면 목록에 다시 나오고, 다 받으면 빠진다', async () => {
    const id = await ship('Y', 5);
    const receiptId = await receive(id, 5);
    expect(await lineOf(id)).toEqual([]);

    const receipt = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receiptId } });
    await request(app.getHttpServer())
      .post(`/api/logistics/shopfloor-receipts/${receiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: receipt.version_no, cancelReason: '잘못 받음' })
      .expect(200);
    expect((await lineOf(id)).map((l) => [l.receivedQty, l.inTransitQty])).toEqual([[null, 5]]);
  });

  it('⭐ 생산 창고 → 자재 창고 재고 이동은 RETURN, 그 밖은 TRANSFER 이고 부분 도착이면 남은 양만 싣는다', async () => {
    const back = await transfer(w.PROD, w.MAT, 'Y', 8);
    const other = await transfer(w.GEN, w.PROD, 'Z', 6);
    expect((await lineOf(back.id)).map((l) => [l.documentTypeCode, l.directionCode, l.documentLineId, l.sentQty, l.receivedQty, l.inTransitQty]))
      .toEqual([['STOCK_TRANSFER', 'RETURN', back.lineId, 8, null, 8]]);
    expect((await lineOf(other.id)).map((l) => [l.directionCode, l.inTransitQty])).toEqual([['TRANSFER', 6]]);

    await arrive(back.id, back.lineId, 3);
    expect((await lineOf(back.id)).map((l) => [l.receivedQty, l.inTransitQty])).toEqual([[3, 5]]);
  });

  it('⭐ 받을 창고 · 품목별 이동 중 합은 재고 조회의 inTransitQty 와 같다', async () => {
    const items = (await list({ size: 200 })).items;
    for (const [warehouse, item] of [[w.PROD, 'X'], [w.PROD, 'Y'], [w.PROD, 'Z'], [w.MAT, 'Y']] as const) {
      const summed = items.filter((l) => l.toWarehouseId === Number(warehouse.warehouseId) && l.itemId === Number(fx.items[item]))
        .reduce((sum, l) => sum + l.inTransitQty, 0);
      const balance = await request(app.getHttpServer())
        .get(`/api/inventory/balances?warehouseId=${warehouse.warehouseId}&itemId=${fx.items[item]}`)
        .set('Cookie', fx.cookie).expect(200);
      expect([item, summed]).toEqual([item, balance.body.summary.inTransitQty]);
    }
  });

  it('처리 끝난 양은 이동 중에서 빠지고 결재를 기다리는 양은 pendingResolutionQty 로 싣는다', async () => {
    const id = await ship('Z', 10);
    const [line] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: id } });
    // 목록은 처리 행의 상태 · 양만 읽는다(처리 자체는 A7).
    await prisma.in_transit_resolution.createMany({
      data: [
        { goods_issue_line_id: line.goods_issue_line_id, resolution_code: 'RETURN_TO_SENDER', qty: 3, reason: PREFIX, status_code: 'DONE',
          resolved_at: new Date(), inventory_transaction_line_id: line.inventory_transaction_line_id },
        { goods_issue_line_id: line.goods_issue_line_id, resolution_code: 'RETURN_TO_SENDER', qty: 2, reason: PREFIX, status_code: 'PENDING_APPROVAL' },
        { goods_issue_line_id: line.goods_issue_line_id, resolution_code: 'RETURN_TO_SENDER', qty: 1, reason: PREFIX, status_code: 'REJECTED' },
      ],
    });
    expect((await lineOf(id)).map((l) => [l.inTransitQty, l.pendingResolutionQty])).toEqual([[7, 2]]);
    // 남은 7 을 다 처리하면 줄이 빠진다.
    await prisma.in_transit_resolution.create({
      data: { goods_issue_line_id: line.goods_issue_line_id, resolution_code: 'RETURN_TO_SENDER', qty: 7, reason: PREFIX, status_code: 'DONE',
        resolved_at: new Date(), inventory_transaction_line_id: line.inventory_transaction_line_id },
    });
    expect(await lineOf(id)).toEqual([]);
    await prisma.in_transit_resolution.deleteMany({ where: { reason: PREFIX } });
  });

  it('정책을 켜기 전 출고(이동 중 아님)는 싣지 않는다', async () => {
    await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p1 }, data: { value_boolean: false } });
    const id = await ship('X', 2);
    await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p1 }, data: { value_boolean: true } });

    expect((await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).in_transit).toBe(false);
    expect(await lineOf(id)).toEqual([]);
  });

  it('보낸·받을 창고 · 번호 앞부분 · 품목 · LOT 으로 거르고 보낸 업무일 · 번호 순으로 쪽을 나눈다', async () => {
    const all = (await list({ size: 200 })).items;
    expect(all.length).toBeGreaterThan(3);
    expect(all.map((l) => [l.businessDate, l.documentNo])).toEqual([...all.map((l) => [l.businessDate, l.documentNo])].sort());

    const pick = all[0];
    expect((await list({ fromWarehouseId: Number(w.PROD.warehouseId) })).items.every((l) => l.fromWarehouseId === Number(w.PROD.warehouseId))).toBe(true);
    expect((await list({ toWarehouseId: Number(w.MAT.warehouseId) })).items.every((l) => l.toWarehouseId === Number(w.MAT.warehouseId))).toBe(true);
    expect((await list({ documentNo: pick.documentNo.slice(0, -1) })).items.map((l) => l.documentNo)).toContain(pick.documentNo);
    expect((await list({ documentNo: `${pick.documentNo}9` })).items).toEqual([]);
    expect((await list({ documentNo: pick.documentNo.slice(1) })).items).toEqual([]);
    expect((await list({ itemId: pick.itemId })).items.every((l) => l.itemId === pick.itemId)).toBe(true);
    expect((await list({ lotId: pick.lotId })).items.every((l) => l.lotId === pick.lotId)).toBe(true);

    const second = await list({ size: 2, page: 2 });
    expect(second.page.total).toBe(all.length);
    expect(second.items).toEqual(all.slice(2, 4));
  });

  it('다른 공장으로 조회하면 이 공장 창고의 줄은 나오지 않는다', async () => {
    expect((await list()).page.total).toBeGreaterThan(0);
    expect((await list({ plantId: Number(await fx.plant('P2')) })).page.total).toBe(0);
  });

  it('plantId 가 없으면 400 · 권한이 없으면 403', async () => {
    await request(app.getHttpServer()).get('/api/inventory/in-transit').set('Cookie', fx.cookie).expect(400);
    await list({}, fx.mobileCookie, 403);
  });

  describe('남은 이동 중 수량 처리(A7)', () => {
    type Resolve = { documentTypeCode: string; documentLineId: number; versionNo: number; resolutionCode: string; qty: number };
    const resolve = (body: Resolve, status: number, key = randomUUID()) =>
      request(app.getHttpServer())
        .post('/api/logistics/warehouse-movements/differences:resolve')
        .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', key)
        .send({ reason: `${PREFIX} 보낸 창고에 남음`, businessDate: '2026-11-07', occurredAt: '2026-11-07T03:00:00.000Z', ...body })
        .expect(status);
    const stockAt = async (locationId: bigint, lotId: number, status: string) =>
      (await prisma.inventory_balance.aggregate({ where: { location_id: locationId, lot_id: lotId, inventory_status_code: status }, _sum: { on_hand_qty: true } }))
        ._sum.on_hand_qty?.toNumber() ?? 0;
    const issueBody = async (goodsIssueId: number, qty: number, resolutionCode = 'RETURN_TO_SENDER'): Promise<Resolve> => {
      const [line] = await lineOf(goodsIssueId);
      return { documentTypeCode: 'GOODS_ISSUE', documentLineId: line.documentLineId, versionNo: line.versionNo, resolutionCode, qty };
    };

    it('⭐ 출고 줄의 남은 양을 되돌리면 이동 중에서 빠져 출고 전 위치·상태로 서고, ERP 로는 보내지 않는다', async () => {
      const id = await ship('X', 10);
      await receive(id, 4);
      const [line] = await lineOf(id);
      const source = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: line.documentLineId } });
      const sent = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: source.inventory_transaction_line_id as bigint } });
      const movingAt = sent.to_location_id as bigint;
      const before = { home: await stockAt(source.source_location_id, line.lotId, 'AVAILABLE'), moving: await stockAt(movingAt, line.lotId, 'IN_TRANSIT') };

      const key = randomUUID();
      const body = await issueBody(id, 2);
      const res = await resolve(body, 201, key);
      expect(res.body).toEqual({ resolutionId: expect.any(Number), approvalRequestNo: null });
      expect((await resolve(body, 201, key)).body).toEqual(res.body);

      expect((await lineOf(id)).map((l) => [l.inTransitQty, l.versionNo])).toEqual([[4, line.versionNo + 1]]);
      expect(await stockAt(source.source_location_id, line.lotId, 'AVAILABLE')).toBe(before.home + 2);
      const resolution = await prisma.in_transit_resolution.findUniqueOrThrow({
        where: { in_transit_resolution_id: res.body.resolutionId }, include: { inventory_transaction_line: true },
      });
      expect(resolution).toMatchObject({ status_code: 'DONE', resolution_code: 'RETURN_TO_SENDER', approval_request_id: null });
      expect(resolution.inventory_transaction_line).toMatchObject({ from_inventory_status_code: 'IN_TRANSIT', to_location_id: source.source_location_id });
      const ledger = await prisma.inventory_transaction.findFirstOrThrow({ where: { inventory_transaction_id: resolution.inventory_transaction_line?.inventory_transaction_id } });
      expect([ledger.transaction_type_code, ledger.business_date.toISOString().slice(0, 10)]).toEqual(['IN_TRANSIT_RETURN', '2026-11-07']);
      expect(await prisma.integration_message.count({ where: { target_id: ledger.inventory_transaction_id } })).toBe(0);
      expect(await stockAt(movingAt, line.lotId, 'IN_TRANSIT')).toBe(before.moving - 2);
      // 남은 4(10 − 받은 4 − 되돌린 2)보다 많이는 못 한다.
      expect((await resolve(await issueBody(id, 5), 400)).body.errors[0]).toMatchObject({ field: 'qty', code: 'RANGE' });
    });

    it('⭐ 원래 위치를 쓸 수 없으면 보낸 창고의 적치 대기로 되돌린다', async () => {
      const id = await ship('Y', 3);
      const body = await issueBody(id, 3);
      const source = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: body.documentLineId } });
      await prisma.location.update({ where: { location_id: source.source_location_id }, data: { is_active: false } });
      try {
        await resolve(body, 201);
      } finally {
        await prisma.location.update({ where: { location_id: source.source_location_id }, data: { is_active: true } });
      }
      const staging = await fx.systemLocation(w.MAT.warehouseId, 'PUTAWAY_STAGING');
      expect(await stockAt(staging, Number(source.lot_id), 'AVAILABLE')).toBe(3);
      expect(await lineOf(id)).toEqual([]);
    });

    it('취소한 수령은 받은 양에 넣지 않고, 결재를 기다리는 양은 다시 처리할 수 없다', async () => {
      const id = await ship('X', 3);
      const receiptId = await receive(id, 3);
      const receipt = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receiptId } });
      await request(app.getHttpServer())
        .post(`/api/logistics/shopfloor-receipts/${receiptId}:cancel`)
        .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
        .send({ versionNo: receipt.version_no, cancelReason: '잘못 받음' })
        .expect(200);
      const body = await issueBody(id, 3);
      await prisma.in_transit_resolution.create({
        data: { goods_issue_line_id: body.documentLineId, resolution_code: 'RETURN_TO_SENDER', qty: 1, reason: `${PREFIX} 대기`, status_code: 'PENDING_APPROVAL' },
      });
      expect((await resolve(body, 400)).body.errors[0]).toMatchObject({ field: 'qty', code: 'RANGE' });
      await resolve({ ...body, qty: 2 }, 201);
      await prisma.in_transit_resolution.deleteMany({ where: { reason: `${PREFIX} 대기` } });
    });

    it('⭐ 재고 이동 줄도 되돌린다 — 부분 도착 뒤 남은 양을 다 되돌리면 목록에서 빠진다', async () => {
      const back = await transfer(w.PROD, w.MAT, 'Y', 4);
      await arrive(back.id, back.lineId, 1);
      const [line] = await lineOf(back.id);
      await resolve({ documentTypeCode: 'STOCK_TRANSFER', documentLineId: back.lineId, versionNo: line.versionNo, resolutionCode: 'RETURN_TO_SENDER', qty: 3 }, 201);
      expect(await lineOf(back.id)).toEqual([]);
    });

    it('남은 양보다 많으면 400 RANGE · 버전이 다르면 409 · 쓰기 전 출고는 400 STATE_LOCKED · 없는 줄은 404', async () => {
      const id = await ship('Z', 5);
      const body = await issueBody(id, 6);
      expect((await resolve(body, 400)).body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'RANGE' })]);
      await resolve({ ...body, qty: 1, versionNo: body.versionNo + 1 }, 409);
      await resolve({ ...body, documentLineId: 2 ** 40 }, 404);

      await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p1 }, data: { value_boolean: false } });
      const old = await ship('Z', 1);
      await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p1 }, data: { value_boolean: true } });
      const oldLine = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: old } });
      const oldIssue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: old } });
      expect((await resolve({ ...body, qty: 1, documentLineId: Number(oldLine.goods_issue_line_id), versionNo: oldIssue.version_no }, 400)).body.errors[0])
        .toMatchObject({ code: 'STATE_LOCKED' });
    });

    const codeOf = async (place: Place) => (await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } })).warehouse_code;
    const ledgerOf = async (resolutionId: number) =>
      (await prisma.in_transit_resolution.findUniqueOrThrow({ where: { in_transit_resolution_id: resolutionId }, include: { inventory_transaction_line: true } }))
        .inventory_transaction_line?.inventory_transaction_id as bigint;
    const queuedOf = (interfaceCode: string, ledgerId: bigint) => prisma.integration_message.count({ where: { message_key: `${interfaceCode}:${ledgerId}` } });
    /** 원장 거래의 송신 메시지를 바꾸개로 만든 행 — 창고 · 수불유형 · 수량. */
    async function sentRows(interfaceCode: string, ledgerId: bigint): Promise<Record<string, unknown>[]> {
      const message = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${interfaceCode}:${ledgerId}` } });
      const asMessage: OutboundMessage = {
        id: message.integration_message_id, interfaceCode, targetTypeCode: message.target_type_code, targetId: message.target_id,
        payload: message.payload as OutboundMessage['payload'],
      };
      const drafts = await (interfaceCode === IF_MAT_MOVE ? matMoveBuilder(prisma) : otherIssueBuilder(prisma)).build(asMessage);
      const columns = interfaceCode === IF_MAT_MOVE ? ['FROM_SL_CD', 'TO_SL_CD', 'ERP_MOV_TYPE', 'MOVE_QTY'] : ['SL_CD', 'ERP_MOV_TYPE', 'ISSUE_QTY'];
      return drafts.map((draft) => Object.fromEntries(columns.map((column) => [column, draft.values[column]])));
    }
    const decide = async (approvalRequestNo: string, action: 'approve' | 'reject', status = 200) => {
      const approval = await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_no: approvalRequestNo } });
      const detail = await request(app.getHttpServer()).get(`/api/app/approval-requests/${approval.approval_request_id}`).set('Cookie', fx.cookie).expect(200);
      const decided = await request(app.getHttpServer()).post(`/api/app/approval-requests/${approval.approval_request_id}:${action}`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string)
        .send(action === 'reject' ? { comment: '다시 확인' } : {}).expect(status);
      return { ...(detail.body as { request: { target: { displayName: string } } }), errors: decided.body.errors as unknown[] };
    };

    it('⭐ LOST 는 결재를 올리고 그 양은 결재 대기 — 승인되면 결재가 끝난 날로 이동 중에서 빠지고 ERP 는 보낸 창고에서 기타출고(I90)', async () => {
      const id = await ship('X', 10);
      const body = await issueBody(id, 3, 'LOST');
      const res = await resolve(body, 201);
      expect(res.body).toEqual({ resolutionId: expect.any(Number), approvalRequestNo: expect.any(String) });
      expect((await lineOf(id)).map((l) => [l.inTransitQty, l.pendingResolutionQty, l.versionNo])).toEqual([[10, 3, body.versionNo + 1]]);
      // 결재 대기 3 은 다시 처리할 수 없다.
      expect((await resolve(await issueBody(id, 8), 400)).body.errors[0]).toMatchObject({ field: 'qty', code: 'RANGE' });

      const detail = await decide(res.body.approvalRequestNo, 'approve');
      const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
      expect(detail.request.target.displayName).toBe(`이동 중 파손·분실 · ${issue.goods_issue_no}`);
      expect((await lineOf(id)).map((l) => [l.inTransitQty, l.pendingResolutionQty, l.versionNo])).toEqual([[7, 0, body.versionNo + 2]]);
      const resolution = await prisma.in_transit_resolution.findUniqueOrThrow({
        where: { in_transit_resolution_id: res.body.resolutionId }, include: { inventory_transaction_line: true },
      });
      expect(resolution.status_code).toBe('DONE');
      expect(resolution.inventory_transaction_line).toMatchObject({ from_inventory_status_code: 'IN_TRANSIT', to_warehouse_id: null });
      const ledger = await prisma.inventory_transaction.findFirstOrThrow({ where: { inventory_transaction_id: resolution.inventory_transaction_line?.inventory_transaction_id } });
      const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } });
      expect([ledger.transaction_type_code, ledger.business_date.toISOString().slice(0, 10)]).toEqual(['IN_TRANSIT_LOSS', localDate(new Date(), plant.timezone_code)]);
      // 이동 중 출고는 하루 합산이라 ERP 는 남은 양을 아직 자재 창고에 둔다 — 거기서 뺀다.
      expect(await sentRows(IF_OTHER_ISSUE, ledger.inventory_transaction_id)).toEqual([{ SL_CD: await codeOf(w.MAT), ERP_MOV_TYPE: 'I90', ISSUE_QTY: '3' }]);
      expect(await queuedOf(IF_MAT_MOVE, ledger.inventory_transaction_id)).toBe(0);
    });

    it('⭐ 반출 때 ERP 로 보낸 재고 이동은 분실을 받을 창고에서 빼고 되돌림을 받을 창고 → 보낸 창고 이동(T01)으로 보낸다 — 하루 합산 이동의 분실은 보낸 창고', async () => {
      const general = await transfer(w.GEN, w.PROD, 'Z', 3);
      const [line] = await lineOf(general.id);
      const returned = await resolve({ documentTypeCode: 'STOCK_TRANSFER', documentLineId: general.lineId, versionNo: line.versionNo, resolutionCode: 'RETURN_TO_SENDER', qty: 1 }, 201);
      const returnLedger = await ledgerOf(returned.body.resolutionId);
      expect(await sentRows(IF_MAT_MOVE, returnLedger)).toEqual([{ FROM_SL_CD: await codeOf(w.PROD), TO_SL_CD: await codeOf(w.GEN), ERP_MOV_TYPE: 'T01', MOVE_QTY: '1' }]);
      const [after] = await lineOf(general.id);
      const lost = await resolve({ documentTypeCode: 'STOCK_TRANSFER', documentLineId: general.lineId, versionNo: after.versionNo, resolutionCode: 'LOST', qty: 2 }, 201);
      await decide(lost.body.approvalRequestNo, 'approve');
      expect(await sentRows(IF_OTHER_ISSUE, await ledgerOf(lost.body.resolutionId))).toEqual([{ SL_CD: await codeOf(w.PROD), ERP_MOV_TYPE: 'I90', ISSUE_QTY: '2' }]);

      // 생산 → 자재 재고 이동은 하루 합산이다 — 되돌림은 안 보내고 분실은 보낸(생산) 창고에서 뺀다.
      const daily = await transfer(w.PROD, w.MAT, 'Y', 2);
      const [dailyLine] = await lineOf(daily.id);
      const dailyReturn = await resolve({ documentTypeCode: 'STOCK_TRANSFER', documentLineId: daily.lineId, versionNo: dailyLine.versionNo, resolutionCode: 'RETURN_TO_SENDER', qty: 1 }, 201);
      expect(await queuedOf(IF_MAT_MOVE, await ledgerOf(dailyReturn.body.resolutionId))).toBe(0);
      const [dailyAfter] = await lineOf(daily.id);
      const dailyLost = await resolve({ documentTypeCode: 'STOCK_TRANSFER', documentLineId: daily.lineId, versionNo: dailyAfter.versionNo, resolutionCode: 'LOST', qty: 1 }, 201);
      await decide(dailyLost.body.approvalRequestNo, 'approve');
      expect(await sentRows(IF_OTHER_ISSUE, await ledgerOf(dailyLost.body.resolutionId))).toEqual([{ SL_CD: await codeOf(w.PROD), ERP_MOV_TYPE: 'I90', ISSUE_QTY: '1' }]);
    });

    it('⭐ LOST 결재가 반려되면 그 양은 다시 남은 이동 중이 된다', async () => {
      const id = await ship('Y', 4);
      const res = await resolve(await issueBody(id, 4, 'LOST'), 201);
      await decide(res.body.approvalRequestNo, 'reject');

      expect((await prisma.in_transit_resolution.findUniqueOrThrow({ where: { in_transit_resolution_id: res.body.resolutionId } })).status_code).toBe('REJECTED');
      expect((await lineOf(id)).map((l) => [l.inTransitQty, l.pendingResolutionQty])).toEqual([[4, 0]]);
      await resolve(await issueBody(id, 4), 201);
    });

    it('결재를 기다리는 사이 받아서 이동 중이 모자라면 승인이 400 으로 되돌아가고 결재는 그대로다', async () => {
      const id = await ship('Z', 5);
      const res = await resolve(await issueBody(id, 2, 'LOST'), 201);
      await receive(id, 5);
      expect((await decide(res.body.approvalRequestNo, 'approve', 400)).errors).toEqual([expect.objectContaining({ field: 'qty', code: 'NEGATIVE_BALANCE' })]);

      expect((await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_no: res.body.approvalRequestNo } })).status_code).toBe('PENDING');
      expect((await prisma.in_transit_resolution.findUniqueOrThrow({ where: { in_transit_resolution_id: res.body.resolutionId } })).status_code).toBe('PENDING_APPROVAL');
    });

    it('남은 양이 있어도 이동 중 재고가 모자라면 되돌림 · 결재 상신 모두 400 — 같은 자리의 다른 상태 재고는 세지 않는다', async () => {
      const id = await ship('Y', 6);
      const sentLine = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: id }, include: { inventory_transaction_line: true } });
      const origin = sentLine.inventory_transaction_line as NonNullable<typeof sentLine.inventory_transaction_line>;
      const here = {
        warehouseId: Number(origin.to_warehouse_id), locationId: Number(origin.to_location_id), qualityStatusCode: origin.to_quality_status_code as string,
      };
      const lotId = Number(sentLine.lot_id);
      // 이동 중을 1 만 남기고 같은 자리 가용으로 돌린다 — 직접 조정은 이동 중 재고도 바꿀 수 있다(통보 124).
      const shift = (await stockAt(origin.to_location_id as bigint, lotId, 'IN_TRANSIT')) - 1;
      const move = (from: string, to: string) => prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
        businessDate: '2026-11-07', occurredAt: new Date('2026-11-07T03:00:00.000Z'), transactionTypeCode: 'INVENTORY_ADJUSTMENT',
        transactionNo: `${PREFIX}-SHIFT-${randomUUID()}`, statusCode: 'POSTED', plantId: Number(fx.ids.p1),
        sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 1, idempotencyKey: `${PREFIX}-${randomUUID()}`, createdBy: Number(fx.ids.user),
        lines: [{
          itemId: Number(sentLine.item_id), lotId, qty: shift, uomId: Number(sentLine.uom_id), ownershipTypeCode: origin.ownership_type_code,
          from: { ...here, inventoryStatusCode: from }, to: { ...here, inventoryStatusCode: to },
        }],
      }));
      await move('IN_TRANSIT', 'AVAILABLE');
      try {
        for (const code of ['RETURN_TO_SENDER', 'LOST']) {
          expect((await resolve(await issueBody(id, 3, code), 400)).body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'NEGATIVE_BALANCE' })]);
        }
      } finally {
        await move('AVAILABLE', 'IN_TRANSIT');
      }
      await resolve(await issueBody(id, 6), 201);
    });

    it('처리 뒤에도 받을 창고 · 품목별 이동 중 합은 재고 조회의 inTransitQty 와 같다', async () => {
      const items = (await list({ size: 200 })).items;
      for (const [warehouse, item] of [[w.PROD, 'X'], [w.PROD, 'Y'], [w.MAT, 'Y']] as const) {
        const summed = items.filter((l) => l.toWarehouseId === Number(warehouse.warehouseId) && l.itemId === Number(fx.items[item]))
          .reduce((sum, l) => sum + l.inTransitQty, 0);
        const balance = await request(app.getHttpServer())
          .get(`/api/inventory/balances?warehouseId=${warehouse.warehouseId}&itemId=${fx.items[item]}`)
          .set('Cookie', fx.cookie).expect(200);
        expect([item, summed]).toEqual([item, balance.body.summary.inTransitQty]);
      }
    });
  });
});
