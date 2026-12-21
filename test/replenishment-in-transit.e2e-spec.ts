/**
 * 보충 출고를 이동 중으로 보낸다(A2 · 사용자 결정 2026-12-20) — 공장 정책을 켜면 자재 창고 → 생산 창고 출고의 도착 줄이
 * `IN_TRANSIT` 으로 서고, 끄면 지금처럼 가용으로 선다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RIT${randomUUID().slice(0, 6)}`;

describe('보충 출고 이동 중 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const gi: Record<string, number> = {};
  const rc: Record<string, number> = {};
  let cancelRouteId: bigint;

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
    // 출고 취소(W-01-13)와 그 승인(W-CO-09)은 상속한 사용자가 한다 — 결재선은 자기 결재 한 단계 공통본이다(취소는 사업부를 안 고른다).
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-13', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    cancelRouteId = await seedRoute(prisma, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
    for (const item of ['X', 'Y', 'Z'] as const) {
      await fx.stock(w.MAT, item, 100);
      await fx.stock(w.GEN, item, 100);
    }
  });

  afterAll(async () => {
    const cancelType = { approval_type_code: 'GOODS_ISSUE_CANCEL', requested_by: fx.ids.user };
    await prisma.approval_step.deleteMany({ where: { approval_request: cancelType } });
    await prisma.approval_request.deleteMany({ where: cancelType });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.document_cancellation.deleteMany({ where: { cancelled_by: fx.ids.user } });
    await prisma.operation_policy.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    await fx.cleanup();
    await app.close();
  });

  async function switchTo(on: boolean): Promise<void> {
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: on, effective_from: new Date('2026-01-01') },
    });
  }
  /** 보충 요청 → 피킹 → 출고 확정. 출고 id 를 낸다. */
  async function ship(item: ItemKey, qty: number, source: Place): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, source.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: source.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number;
  }
  const arrived = async (item: ItemKey) => {
    const rows = await prisma.inventory_balance.groupBy({
      by: ['inventory_status_code'],
      where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items[item] },
      _sum: { on_hand_qty: true },
    });
    return Object.fromEntries(rows.map((r) => [r.inventory_status_code, r._sum.on_hand_qty?.toNumber() ?? 0]));
  };
  /** W-02-12 「하나씩 받기」 — 받은 양은 `received(출고 양)`. */
  async function send(goodsIssueId: number, received: (qty: number) => number, status: number) {
    const issued = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId }, orderBy: { line_no: 'asc' } });
    const res = await request(app.getHttpServer())
      .post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        businessDate: '2026-11-06', receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: issued.map((l) => {
          const got = received(l.issue_qty.toNumber());
          return {
            goodsIssueLineId: Number(l.goods_issue_line_id), itemId: Number(l.item_id), lotId: Number(l.lot_id), uomId: Number(l.uom_id),
            issuedQty: l.issue_qty.toNumber(), receivedQty: got, ...(got === l.issue_qty.toNumber() ? {} : { varianceReasonCode: 'DAMAGED_IN_TRANSIT' }),
          };
        }),
      })
      .expect(status);
    return res.body as Record<string, unknown>;
  }
  const receive = async (goodsIssueId: number, received = (qty: number) => qty) =>
    (await send(goodsIssueId, received, 201)).shopfloorReceipt as { shopfloorReceiptId: number; stockPosted: boolean };
  const rejected = async (goodsIssueId: number) =>
    (await send(goodsIssueId, (qty) => qty, 400)).errors as { field: string; code: string }[];
  const versionOf = async (shopfloorReceiptId: number) =>
    (await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: shopfloorReceiptId } })).version_no;
  const cancel = async (shopfloorReceiptId: number, status = 200, versionNo?: number) =>
    (await request(app.getHttpServer())
      .post(`/api/logistics/shopfloor-receipts/${shopfloorReceiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', randomUUID())
      .send({ versionNo: versionNo ?? (await versionOf(shopfloorReceiptId)), cancelReason: '잘못 받음' })
      .expect(status)).body as Record<string, unknown>;
  const putawayOf = async (shopfloorReceiptId: number) =>
    (await prisma.putaway_task.findMany({ where: { shopfloor_receipt_line: { shopfloor_receipt_id: shopfloorReceiptId } } })).map((t) => t.status_code);
  const stockOf = async (warehouseId: bigint, item: ItemKey, status: string) =>
    (await prisma.inventory_balance.aggregate({
      where: { warehouse_id: warehouseId, item_id: fx.items[item], inventory_status_code: status }, _sum: { on_hand_qty: true },
    }))._sum.on_hand_qty?.toNumber() ?? 0;
  const issueVersion = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).version_no;
  const requestIssueCancel = async (goodsIssueId: number, status: number) =>
    (await request(app.getHttpServer())
      .post(`/api/logistics/document-progress/GOODS_ISSUE/${goodsIssueId}:request-cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(await issueVersion(goodsIssueId)))
      .send({ reason: '잘못 보냄' })
      .expect(status)).body as { approvalRequestId?: number; errors?: { code: string; message: string }[] };
  /** 취소 요청 → 자기 결재 승인 → 취소 실행. */
  async function cancelIssue(goodsIssueId: number): Promise<void> {
    const { approvalRequestId } = await requestIssueCancel(goodsIssueId, 202);
    const detail = await request(app.getHttpServer()).get(`/api/app/approval-requests/${approvalRequestId}`).set('Cookie', fx.cookie).expect(200);
    await request(app.getHttpServer()).post(`/api/app/approval-requests/${approvalRequestId}:approve`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string).send({}).expect(200);
    await request(app.getHttpServer()).post(`/api/logistics/document-progress/GOODS_ISSUE/${goodsIssueId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(await issueVersion(goodsIssueId)))
      .expect(200);
  }
  const receiptLedger = async (shopfloorReceiptId: number) =>
    (await prisma.shopfloor_receipt_line.findMany({ where: { shopfloor_receipt_id: shopfloorReceiptId } })).map((l) => l.inventory_transaction_line_id);
  const inTransitFlag = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).in_transit;

  it('⭐ 정책을 켠 공장의 자재 창고 → 생산 창고 출고는 생산 창고에 IN_TRANSIT 으로 서고 in_transit 이 켜진다', async () => {
    await switchTo(true);
    const id = await ship('X', 30, w.MAT);
    gi.X = id;

    expect(await arrived('X')).toEqual({ IN_TRANSIT: 30 });
    expect(await inTransitFlag(id)).toBe(true);
    const source = await prisma.inventory_balance.aggregate({ where: { warehouse_id: w.MAT.warehouseId, item_id: fx.items.X }, _sum: { on_hand_qty: true } });
    expect(source._sum.on_hand_qty?.toNumber()).toBe(70);
  });

  it('⭐ 정책을 끄면 지금처럼 가용으로 서고 in_transit 은 꺼져 있다', async () => {
    await switchTo(false);
    const id = await ship('Y', 20, w.MAT);
    gi.Y = id;

    expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
    expect(await inTransitFlag(id)).toBe(false);
  });

  it('출발이 자재 창고가 아니면 정책을 켜도 이동 중이 아니다', async () => {
    await switchTo(true);
    const id = await ship('Z', 10, w.GEN);

    expect(await arrived('Z')).toEqual({ AVAILABLE: 10 });
    expect(await inTransitFlag(id)).toBe(false);
  });

  it('⭐ 이동 중 출고를 다 받으면 이동 중이 비고 생산 창고 가용으로 서며 줄마다 원장 줄을 남긴다', async () => {
    const receipt = await receive(gi.X);
    rc.X = receipt.shopfloorReceiptId;

    expect(receipt.stockPosted).toBe(true);
    expect(await arrived('X')).toEqual({ IN_TRANSIT: 0, AVAILABLE: 30 });
    const ledger = await receiptLedger(receipt.shopfloorReceiptId);
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger.every((id) => id !== null)).toBe(true);
  });

  it('⭐ 덜 받으면 받은 양만 가용으로 서고 나머지는 이동 중에 남는다', async () => {
    await switchTo(true);
    await receive(await ship('X', 30, w.MAT), (qty) => qty - 5);

    expect(await arrived('X')).toEqual({ IN_TRANSIT: 5, AVAILABLE: 55 });
  });

  it('이동 중이 아닌 출고의 수령은 재고를 옮기지 않고 기록만 한다', async () => {
    const receipt = await receive(gi.Y);
    rc.Y = receipt.shopfloorReceiptId;

    expect(receipt.stockPosted).toBe(false);
    expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
    expect(await receiptLedger(receipt.shopfloorReceiptId)).toEqual([null]);
  });

  it('이동 중 수량이 받은 양보다 모자라면 400 NEGATIVE_BALANCE 이고 아무것도 옮기지 않는다', async () => {
    await switchTo(true);
    const id = await ship('Z', 10, w.MAT);
    // 다른 길(분실 처리 등)이 이동 중 재고를 먼저 뺀 상황 — 원장으로만 뺀다.
    const [line] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: id }, include: { inventory_transaction_line: true } });
    const origin = line.inventory_transaction_line;
    if (origin === null) throw new Error('출고 줄에 원장이 없다');
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-05', occurredAt: new Date(), transactionTypeCode: 'INVENTORY_ADJUSTMENT', transactionNo: `${PREFIX}-ADJ`,
      statusCode: 'POSTED', plantId: Number(fx.ids.p1), sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 1, idempotencyKey: `${PREFIX}-ADJ`,
      lines: [{
        itemId: Number(line.item_id), lotId: Number(line.lot_id), qty: 4, uomId: Number(line.uom_id), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(origin.to_warehouse_id), locationId: Number(origin.to_location_id), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'IN_TRANSIT' },
      }],
    }));

    expect(await rejected(id)).toEqual([expect.objectContaining({ field: 'lines[0].receivedQty', code: 'NEGATIVE_BALANCE' })]);
    expect(await arrived('Z')).toEqual({ IN_TRANSIT: 6, AVAILABLE: 10 });
    expect(await prisma.shopfloor_receipt.count({ where: { goods_issue_id: id } })).toBe(0);
  });

  describe('수령 취소', () => {
    it('⭐ 이동 중으로 받은 수령을 취소하면 받은 양이 이동 중으로 돌아가고 대기 적치 지시가 취소되며 다시 받을 수 있다', async () => {
      expect(await putawayOf(rc.X)).toEqual(['PENDING']);
      const body = await cancel(rc.X);

      expect(body.shopfloorReceipt).toMatchObject({ statusCode: 'CANCELLED', cancelReason: '잘못 받음', cancelledByName: '보충' });
      expect(await arrived('X')).toEqual({ IN_TRANSIT: 35, AVAILABLE: 25 });
      expect(await putawayOf(rc.X)).toEqual(['CANCELLED']);
      const arrivals = await request(app.getHttpServer()).get('/api/logistics/replenishment-requests/arrivals')
        .query({ plantId: Number(fx.ids.p1), size: 100 }).set('Cookie', fx.replenishmentCookie).expect(200);
      expect(arrivals.body.items.map((row: { goodsIssueId: number }) => row.goodsIssueId)).toContain(gi.X);

      const again = await receive(gi.X);
      expect(again.stockPosted).toBe(true);
      expect(await arrived('X')).toEqual({ IN_TRANSIT: 5, AVAILABLE: 55 });
    });

    it('이동 중이 아닌 출고의 수령을 취소하면 전표만 취소되고 재고는 그대로다', async () => {
      await cancel(rc.Y);

      expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
      expect((await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: rc.Y } })).status_code).toBe('CANCELLED');
    });

    it('⭐ 받은 LOT 이 수령 뒤 수령 위치에서 빠졌으면 409 STATE_LOCKED 이고 메시지에 LOT 번호가 있다', async () => {
      await switchTo(true);
      const receipt = await receive(await ship('Y', 10, w.MAT));
      const [line] = await prisma.shopfloor_receipt_line.findMany({
        where: { shopfloor_receipt_id: receipt.shopfloorReceiptId }, include: { lot: true, inventory_transaction_line: true },
      });
      const at = line.inventory_transaction_line;
      if (at === null) throw new Error('수령 원장이 없다');
      await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
        businessDate: '2026-11-06', occurredAt: new Date(), transactionTypeCode: 'INVENTORY_ADJUSTMENT', transactionNo: `${PREFIX}-ADJ2`,
        statusCode: 'POSTED', plantId: Number(fx.ids.p1), sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 2, idempotencyKey: `${PREFIX}-ADJ2`,
        lines: [{
          itemId: Number(line.item_id), lotId: Number(line.lot_id), qty: 3, uomId: Number(line.uom_id), ownershipTypeCode: 'OWNED',
          from: { warehouseId: Number(at.to_warehouse_id), locationId: Number(at.to_location_id), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
        }],
      }));

      const body = await cancel(receipt.shopfloorReceiptId, 409);
      expect(body.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: expect.stringContaining(line.lot.lot_no) })]);
      expect((await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receipt.shopfloorReceiptId } })).status_code).toBe('REGISTERED');
    });

    it('버전이 다르면 409 저장 충돌이고 이미 취소한 수령은 409 STATE_LOCKED 다', async () => {
      await switchTo(true);
      const receipt = await receive(await ship('Z', 5, w.MAT));
      const stale = await versionOf(receipt.shopfloorReceiptId);
      await prisma.shopfloor_receipt.update({ where: { shopfloor_receipt_id: receipt.shopfloorReceiptId }, data: { version_no: { increment: 1 } } });
      const conflict = await cancel(receipt.shopfloorReceiptId, 409, stale);
      expect(conflict.errors).toBeUndefined();

      expect((await cancel(rc.Y, 409)).errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED' })]);
    });
  });

  describe('출고 취소', () => {
    it('⭐ 받기 전 이동 중 출고를 취소하면 이동 중에서 빠져 자재 창고로 돌아간다', async () => {
      await switchTo(true);
      const before = { moving: await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT'), source: await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE') };
      const id = await ship('Y', 6, w.MAT);
      expect(await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')).toBe(before.moving + 6);

      await cancelIssue(id);

      expect(await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')).toBe(before.moving);
      expect(await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE')).toBe(before.source);
    });

    it('⭐ 받은 이동 중 출고는 취소를 요청할 수 없고 수령을 취소하면 다시 취소할 수 있다', async () => {
      await switchTo(true);
      const source = await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE');
      const id = await ship('Y', 4, w.MAT);
      const receipt = await receive(id);

      const detail = await request(app.getHttpServer()).get(`/api/logistics/document-progress/GOODS_ISSUE/${id}`).set('Cookie', fx.cookie).expect(200);
      expect(detail.body.progress).toMatchObject({ cancellable: false, cancelBlockedReasonCode: 'STATE_LOCKED' });
      const refused = await requestIssueCancel(id, 400);
      expect(refused.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: expect.stringContaining('수령') })]);

      await cancel(receipt.shopfloorReceiptId);
      await cancelIssue(id);
      expect(await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE')).toBe(source);
    });
  });
});
