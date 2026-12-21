/**
 * 이동 중 목록(A6 · 사용자 결정 2026-12-20 · 2026-12-21) — 보충 출고 · 재고 이동의 받지 않은 양을 전표 줄마다.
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
    await prisma.role_permission.createMany({ data: ['W-01-07', 'M-01-10'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: true, effective_from: new Date('2026-01-01') },
    });
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(w.MAT, item, 100);
    await fx.stock(w.PROD, 'Y', 30);
    await fx.stock(w.GEN, 'Z', 30);
  });

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { reason: PREFIX } });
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
});
