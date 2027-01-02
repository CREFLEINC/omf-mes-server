/**
 * 보충 출고를 이동 중으로 보낸다(A2 · 사용자 결정 2026-12-20) — 공장 정책을 켜면 자재 창고 → 생산 창고 출고의 도착 줄이
 * `IN_TRANSIT` 으로 서고, 끄면 지금처럼 가용으로 선다.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { replenishmentStock } from '../src/core/material-issue/replenishment-stock';
import { fillStock } from '../src/production/work-order/close-adjustment/close-adjustment-fill';
import { assertCountBookCurrent } from '../src/inventory/adjustment/count-book-guard';
import { resolveLineDimensions } from '../src/inventory/adjustment/inventory-adjustment-rules';
import { snapshotOf } from '../src/inventory/count/inventory-count-create.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { beforeAlwaysOn } from './support/legacy-in-transit-issue';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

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
    fx.ids.department = await fx.department('D', [w.PROD.warehouseId]);
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    // 출고 취소(W-01-13)와 그 승인(W-CO-09)은 상속한 사용자가 한다 — 결재선은 자기 결재 한 단계 공통본이다(취소는 사업부를 안 고른다).
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-13', 'W-CO-09', 'M-01-05', 'W-01-07'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    cancelRouteId = await seedRoute(prisma, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
    for (const item of ['X', 'Y', 'Z'] as const) {
      await fx.stock(w.MAT, item, 100);
      await fx.stock(w.GEN, item, 100);
    }
  });

  afterAll(async () => {
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    const cancelType = { approval_type_code: 'GOODS_ISSUE_CANCEL', requested_by: fx.ids.user };
    await prisma.approval_step.deleteMany({ where: { approval_request: cancelType } });
    await prisma.approval_request.deleteMany({ where: cancelType });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.document_cancellation.deleteMany({ where: { cancelled_by: fx.ids.user } });
    await prisma.operation_policy.deleteMany({ where: { plant: { plant_code: { startsWith: PREFIX } } } });
    const counted = { warehouse: { warehouse_code: { startsWith: PREFIX } } };
    await prisma.inventory_count_line.deleteMany({ where: { inventory_count: counted } });
    await prisma.inventory_count.deleteMany({ where: counted });
    await fx.cleanup();
    await app.close();
  });

  /** 옛 스위치를 꺼 둔 행 — 서버가 더는 읽지 않는다(늘 켜짐 · 사용자 결정 2026-12-21). */
  async function oldSwitchOff(): Promise<void> {
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: false, effective_from: new Date('2026-01-01') },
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

  it('⭐ 자재 창고 → 생산 창고 출고는 옛 정책 행을 꺼 두어도 생산 창고에 IN_TRANSIT 으로 서고 in_transit 이 켜진다(늘 켜짐)', async () => {
    await oldSwitchOff();
    const id = await ship('X', 30, w.MAT);
    gi.X = id;

    expect(await arrived('X')).toEqual({ IN_TRANSIT: 30 });
    expect(await inTransitFlag(id)).toBe(true);
    const source = await prisma.inventory_balance.aggregate({ where: { warehouse_id: w.MAT.warehouseId, item_id: fx.items.X }, _sum: { on_hand_qty: true } });
    expect(source._sum.on_hand_qty?.toNumber()).toBe(70);
  });

  it('늘 켜짐 전에 확정한 출고는 가용으로 섰고 in_transit 이 꺼져 있다 — 뒤 시험이 그 출고의 수령을 본다', async () => {
    const id = await beforeAlwaysOn(prisma, w.MAT.warehouseId, () => ship('Y', 20, w.MAT));
    gi.Y = id;

    expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
    expect(await inTransitFlag(id)).toBe(false);
  });

  it('출발이 자재 창고가 아니면 이동 중이 아니다', async () => {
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
    await receive(await ship('X', 30, w.MAT), (qty) => qty - 5);

    expect(await arrived('X')).toEqual({ IN_TRANSIT: 5, AVAILABLE: 55 });
  });

  it('늘 켜짐 전에 확정한 출고(이동 중 아님)의 수령은 재고를 옮기지 않고 기록만 한다', async () => {
    const receipt = await receive(gi.Y);
    rc.Y = receipt.shopfloorReceiptId;

    expect(receipt.stockPosted).toBe(false);
    expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
    expect(await receiptLedger(receipt.shopfloorReceiptId)).toEqual([null]);
  });

  it('이동 중 수량이 받은 양보다 모자라면 400 NEGATIVE_BALANCE 이고 아무것도 옮기지 않는다', async () => {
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

      expect(body.shopfloorReceipt).toMatchObject({ statusCode: 'CANCELLED', cancelReason: '잘못 받음', cancelledByName: '보충', receivedByName: '보충' });
      expect(await arrived('X')).toEqual({ IN_TRANSIT: 35, AVAILABLE: 25 });
      expect(await putawayOf(rc.X)).toEqual(['CANCELLED']);
      const arrivals = await request(app.getHttpServer()).get('/api/logistics/replenishment-requests/arrivals')
        .query({ plantId: Number(fx.ids.p1), size: 100 }).set('Cookie', fx.replenishmentCookie).expect(200);
      expect(arrivals.body.items.map((row: { goodsIssueId: number }) => row.goodsIssueId)).toContain(gi.X);

      const again = await receive(gi.X);
      expect(again.stockPosted).toBe(true);
      expect(await arrived('X')).toEqual({ IN_TRANSIT: 5, AVAILABLE: 55 });
    });

    it('늘 켜짐 전에 확정한 출고(이동 중 아님)의 수령을 취소하면 전표만 취소되고 재고는 그대로다', async () => {
      await cancel(rc.Y);

      expect(await arrived('Y')).toEqual({ AVAILABLE: 20 });
      expect((await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: rc.Y } })).status_code).toBe('CANCELLED');
    });

    it('⭐ 받은 LOT 이 수령 뒤 수령 위치에서 빠졌으면 409 STATE_LOCKED 이고 메시지에 LOT 번호가 있다', async () => {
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
      const before = { moving: await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT'), source: await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE') };
      const id = await ship('Y', 6, w.MAT);
      expect(await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')).toBe(before.moving + 6);

      const shown = async () => (await request(app.getHttpServer()).get(`/api/logistics/goods-issues/${id}`).set('Cookie', fx.cookie).expect(200)).body.goodsIssue;
      expect(await shown()).toMatchObject({ cancelledAt: null, cancelledByName: null, cancelReason: null });
      await cancelIssue(id);

      expect(await shown()).toMatchObject({ statusCode: 'CANCELLED', cancelledAt: expect.any(String), cancelledByName: '출고요청시험', cancelReason: '잘못 보냄' });
      expect(await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')).toBe(before.moving);
      expect(await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE')).toBe(before.source);
    });

    it('⭐ 받은 이동 중 출고는 취소를 요청할 수 없고 수령을 취소하면 다시 취소할 수 있다', async () => {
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

  describe('이동 중 재고는 쓰지 않는다(A5a)', () => {
    const staged = async (item: ItemKey, status: string) => {
      const staging = await fx.systemLocation(w.PROD.warehouseId, 'PUTAWAY_STAGING');
      return (await prisma.inventory_balance.aggregate({
        where: { location_id: staging, item_id: fx.items[item], inventory_status_code: status }, _sum: { on_hand_qty: true },
      }))._sum.on_hand_qty?.toNumber() ?? 0;
    };
    const pendingPutaway = async (item: ItemKey) => prisma.putaway_task.findMany({ where: { item_id: fx.items[item], status_code: 'PENDING' } });
    /** 10 을 보내 4 만 받는다 — 적치 대기에 가용 4 · 이동 중 6 이 함께 선다. */
    async function partlyReceived(item: ItemKey): Promise<void> {
      await fx.stock(w.MAT, item, 100);
      await receive(await ship(item, 10, w.MAT), () => 4);
      expect([await staged(item, 'AVAILABLE'), await staged(item, 'IN_TRANSIT')]).toEqual([4, 6]);
    }

    it('⭐ 적치 대기의 받은 가용만 집어 내고, 가용이 다 나가면 적치 지시가 정리된다', async () => {
      await partlyReceived('W');
      expect(await pendingPutaway('W')).toHaveLength(1);
      w.PROD2 = await fx.warehouse(fx.ids.p1, 'PROD2', 'PRODUCTION');
      await fx.manage(w.PROD2.warehouseId, 'W', w.PROD.warehouseId);
      const res = await fx.create({ productionWarehouseId: w.PROD2.warehouseId, lines: [{ item: 'W', qty: 4, source: w.PROD.warehouseId }] }).expect(201);
      const id = BigInt(res.body.requests[0].materialIssueRequestId);
      const [order] = await fx.pickings(id);
      const { lot } = await prisma.inventory_balance.findFirstOrThrow({
        where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items.W, inventory_status_code: 'AVAILABLE', on_hand_qty: { gt: 0 } }, select: { lot: { select: { lot_no: true } } },
      });
      await request(app.getHttpServer())
        .post(`/api/logistics/picking-orders/${order.picking_order_id}:pick-item`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
        .send({ lotNo: lot?.lot_no, qty: 4, businessDate: '2026-11-06', occurredAt: new Date().toISOString() })
        .expect(200);
      await fx.issue(id, 4);

      expect([await staged('W', 'AVAILABLE'), await staged('W', 'IN_TRANSIT')]).toEqual([0, 6]);
      expect(await pendingPutaway('W')).toHaveLength(0);
    });

    it('⭐ 적치 완료는 받은 가용만 옮기고 받지 않은 이동 중은 적치 대기에 남긴다', async () => {
      await partlyReceived('V');
      const [task] = await pendingPutaway('V');
      await request(app.getHttpServer())
        .post(`/api/logistics/putaway-tasks/${task.putaway_task_id}:complete`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
        .send({ businessDate: '2026-11-06', occurredAt: new Date().toISOString(), actualLocationId: Number(w.PROD.locationId) })
        .expect(200);

      expect([await staged('V', 'AVAILABLE'), await staged('V', 'IN_TRANSIT')]).toEqual([0, 6]);
      expect(await stockOf(w.PROD.warehouseId, 'V', 'IN_TRANSIT')).toBe(6);
    });

    it('⭐ W/O 마감 채움은 같은 LOT 의 이동 중 행을 깎지 않고 가용 행에서 채운다', async () => {
      await fx.stock(w.MAT, 'Y', 100);
      const issued = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: await ship('Y', 10, w.MAT) } });
      const held = await prisma.inventory_balance.aggregate({
        where: { lot_id: issued.lot_id, inventory_status_code: { not: 'IN_TRANSIT' } }, _sum: { available_qty: true },
      });
      const lot = { itemId: issued.item_id, lotId: issued.lot_id, uomId: issued.uom_id };

      const available = held._sum.available_qty?.toNumber() ?? 0;

      expect((await fillStock(prisma, lot, new Prisma.Decimal(1), undefined, false)).available.toNumber()).toBe(available);
      expect((await fillStock(prisma, lot, new Prisma.Decimal(available + 1), undefined, false)).lines).toBeNull();
    });
  });

  describe('실사는 이동 중을 장부에 넣지 않는다(A5b)', () => {
    type Dim = { location_id: bigint; item_id: bigint; lot_id: bigint | null; uom_id: bigint };
    const keyOf = (d: { locationId: number | bigint; itemId: number | bigint; lotId: number | bigint | null; uomId: number | bigint }) =>
      [d.locationId, d.itemId, d.lotId, d.uomId].map(String).join(':');
    const dimOf = (d: Dim) => keyOf({ locationId: d.location_id, itemId: d.item_id, lotId: d.lot_id, uomId: d.uom_id });
    const book = async (inTransit: boolean) =>
      (await prisma.inventory_balance.groupBy({
        by: ['location_id', 'item_id', 'lot_id', 'uom_id'],
        where: { warehouse_id: w.PROD.warehouseId, inventory_status_code: inTransit ? 'IN_TRANSIT' : { not: 'IN_TRANSIT' } },
        _sum: { on_hand_qty: true },
      })).filter((row) => !(row._sum.on_hand_qty?.isZero() ?? true));

    it('⭐ 개시 장부 · 줄 화면의 지금 장부 · 반영 직전 장부 확인 · 실사 조정 차원이 모두 이동 중을 뺀다', async () => {
      await fx.stock(w.MAT, 'X', 100);
      await receive(await ship('X', 10, w.MAT), () => 4);
      const stocked = new Map((await book(false)).map((row) => [dimOf(row), row._sum.on_hand_qty?.toNumber()]));
      const inTransit = await book(true);
      const mixed = inTransit.find((row) => stocked.has(dimOf(row)));
      expect(mixed).toBeDefined();

      const created = await request(app.getHttpServer())
        .post('/api/inventory/counts')
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
        .send({ countTypeCode: 'CYCLE', warehouseId: Number(w.PROD.warehouseId), plannedDate: '2026-11-06', blindCount: false })
        .expect(201);
      const countId = created.body.inventoryCount.inventoryCountId as number;
      const lines = (await request(app.getHttpServer()).get(`/api/inventory/counts/${countId}/lines`).query({ size: 200 }).set('Cookie', fx.cookie).expect(200))
        .body.items as { inventoryCountLineId: number; locationId: number; itemId: number; lotId: number | null; uomId: number; systemQty: number }[];
      expect(new Map(lines.map((l) => [keyOf(l), l.systemQty]))).toEqual(stocked);
      const live = await prisma.inventory_count_line.findMany({ where: { inventory_count_id: countId } });
      expect(new Map(live.map((l) => [dimOf(l), l.system_qty.toNumber()]))).toEqual(stocked);
      const typed = await snapshotOf(prisma, w.PROD.warehouseId, ['RAW_MATERIAL']);
      expect(new Map(typed.map((row) => [dimOf(row), Number(row.system_qty)]))).toEqual(stocked);

      const line = lines.find((l) => keyOf(l) === dimOf(mixed as Dim)) as (typeof lines)[number];
      await expect(prisma.$transaction((tx) => assertCountBookCurrent(tx, [{
        inventoryCountLineId: BigInt(line.inventoryCountLineId), locationId: BigInt(line.locationId), itemId: BigInt(line.itemId),
        lotId: line.lotId === null ? null : BigInt(line.lotId), uomId: BigInt(line.uomId), adjustmentQty: new Prisma.Decimal(0),
      }]))).resolves.toBeUndefined();

      const org = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: w.PROD.warehouseId }, include: { plant: true } });
      const orgs = new Map([[line.locationId, {
        legal_entity_id: org.plant.legal_entity_id, business_unit_id: org.business_unit_id, plant_id: org.plant_id, warehouse_id: org.warehouse_id,
      }]]);
      const adjust = { locationId: line.locationId, itemId: line.itemId, lotId: line.lotId, adjustmentQty: -1, reasonCode: 'COUNT' };
      await expect(resolveLineDimensions(prisma, [{ ...adjust, inventoryCountLineId: line.inventoryCountLineId }] as never, orgs, 'lines'))
        .resolves.toEqual([{ qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' }]);
      // 실사가 아닌 직접 조정은 지금처럼 두 행을 다 본다 — 이동 중 잔여를 털 수 있어야 한다(통보 124).
      await expect(resolveLineDimensions(prisma, [adjust] as never, orgs, 'lines')).rejects.toBeDefined();
    });
  });

  describe('보충 판단은 이동 중을 들어오는 양으로 센다(A5c)', () => {
    const inProgress = async (item: ItemKey) => {
      const pair = { warehouseId: w.PROD.warehouseId, itemId: fx.items[item] };
      const computed = (await replenishmentStock(prisma, [pair])).get(`${pair.warehouseId}:${pair.itemId}`)?.inProgressQty.toNumber();
      const listed = await request(app.getHttpServer())
        .get('/api/logistics/replenishment-items')
        .query({ plantId: Number(fx.ids.p1), productionWarehouseId: Number(w.PROD.warehouseId), itemId: Number(fx.items[item]) })
        .set('Cookie', fx.replenishmentCookie)
        .expect(200);
      expect(listed.body.items.map((row: { inProgressQty: number }) => row.inProgressQty)).toEqual([computed]);
      return computed;
    };

    it('⭐ 요청 → 이동 중 출고 → 일부 수령 동안 진행 중 보충은 받지 않은 양만큼 남는다', async () => {
      await fx.stock(w.MAT, 'Z', 100);
      await fx.manage(w.PROD.warehouseId, 'Z', w.MAT.warehouseId);
      const before = (await inProgress('Z')) as number;
      const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Z', qty: 10, source: w.MAT.warehouseId }] }).expect(201);
      const id = BigInt(res.body.requests[0].materialIssueRequestId);
      expect(await inProgress('Z')).toBe(before + 10);

      await fx.pick(id, 10);
      const issueId = (await fx.issue(id, 10)).body.goodsIssue.goodsIssueId as number;
      expect(await inTransitFlag(issueId)).toBe(true);
      expect(await inProgress('Z')).toBe(before + 10);

      await receive(issueId, () => 4);
      expect(await inProgress('Z')).toBe(before + 6);
    });
  });

  describe('창고 보충으로 들어올 수량', () => {
    const at = (): { plantId: number; productionWarehouseId: number } => ({ plantId: Number(fx.ids.p1), productionWarehouseId: Number(w.PROD.warehouseId) });
    const read = async (path: string, query: Record<string, unknown>) =>
      (await request(app.getHttpServer()).get(`/api/logistics/${path}`).query(query).set('Cookie', fx.replenishmentCookie).expect(200)).body;
    const incoming = async (...items: ItemKey[]): Promise<number[][]> => {
      const body = await read('replenishment-requests/incoming', { ...at(), itemIds: items.map((item) => Number(fx.items[item])).join(',') });
      const matches = contractValidator('logistics-01자재창고.json', 'GET /logistics/replenishment-requests/incoming');
      expect(matches(body) || matches.errors).toBe(true);
      expect(body.items.map((row: { itemId: number }) => row.itemId)).toEqual(items.map((item) => Number(fx.items[item])));
      return body.items.map((row: Record<string, number>) => [row.notIssuedQty, row.onTheWayQty, row.incomingQty]);
    };
    /** 화면이 하던 계산 — 끝나지 않은 보충 요청의 상세와 도착 대기 두 목록을 끝까지 받아 더한다. */
    async function onScreen(item: ItemKey): Promise<number[]> {
      const itemId = Number(fx.items[item]);
      type Line = { itemId: number; requestedQty: number; issuedQty: number; remainingQty: number };
      const { items } = await read('material-issue-requests', {
        requestTypeCode: 'REPLENISHMENT', replenishmentStatus: 'DISPATCHED,IN_PROGRESS', destinationWarehouseId: at().productionWarehouseId, itemId, size: 200,
      });
      const details = await Promise.all(items.map((row: { materialIssueRequestId: number }) => read(`material-issue-requests/${row.materialIssueRequestId}`, {})));
      const arrivals = await Promise.all(['WAITING', 'PARTIAL'].map((receiptState) => read('replenishment-requests/arrivals', { ...at(), receiptState, size: 200 })));
      const sum = (lines: Line[], of: (line: Line) => number): number => lines.filter((line) => line.itemId === itemId).reduce((total, line) => total + of(line), 0);
      const waiting = sum(details.flatMap((detail) => detail.lines), (line) => Math.max(line.requestedQty - line.issuedQty, 0));
      const moving = sum(arrivals.flatMap((body) => body.items.flatMap((row: { lines: Line[] }) => row.lines)), (line) => line.remainingQty);
      return [waiting, moving, waiting + moving];
    }

    it('일부 출고 · 덜 받음 · 되돌림 · 잔량 마감 · 요청 취소를 지나는 동안 화면이 하던 계산과 같다', async () => {
      await fx.stock(w.MAT, 'W', 100);
      await fx.manage(w.PROD.warehouseId, 'W', w.MAT.warehouseId);
      const [[waiting, moving]] = await incoming('W');
      const expectNow = async (more: [number, number]): Promise<void> => {
        const [now] = await incoming('W');
        expect(now).toEqual([waiting + more[0], moving + more[1], waiting + moving + more[0] + more[1]]);
        expect(now).toEqual(await onScreen('W'));
      };
      const order = async (qty: number): Promise<bigint> => {
        const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'W', qty, source: w.MAT.warehouseId }] }).expect(201);
        return BigInt(res.body.requests[0].materialIssueRequestId);
      };
      const post = async (path: string, body: object, status: number): Promise<void> => {
        await request(app.getHttpServer()).post(`/api/logistics/${path}`).set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID()).send(body).expect(status);
      };
      const requestVersion = async (id: bigint): Promise<number> =>
        (await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: id } })).version_no;

      const id = await order(20);
      await expectNow([20, 0]);
      await fx.pick(id, 12);
      const issueId = (await fx.issue(id, 12)).body.goodsIssue.goodsIssueId as number;
      await expectNow([8, 12]);
      await receive(issueId, () => 4);
      await expectNow([8, 8]);
      const [line] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: issueId } });
      await post('warehouse-movements/differences:resolve', {
        reason: `${PREFIX} 안 옴`, businessDate: '2026-11-07', occurredAt: '2026-11-07T03:00:00.000Z', documentTypeCode: 'GOODS_ISSUE',
        documentLineId: Number(line.goods_issue_line_id), versionNo: await issueVersion(issueId), resolutionCode: 'RETURN_TO_SENDER', qty: 3,
      }, 201);
      await expectNow([8, 5]);
      // 요청을 닫아도 이미 나간 것은 온다.
      await post(`material-issue-requests/${id}:close-remaining`, { versionNo: await requestVersion(id), reasonCode: 'STOCK_OUT' }, 200);
      await expectNow([0, 5]);
      const cancelled = await order(7);
      await expectNow([7, 5]);
      await post(`material-issue-requests/${cancelled}:cancel`, { versionNo: await requestVersion(cancelled), reason: '잘못 요청' }, 200);
      await expectNow([0, 5]);
    });

    it('여러 품목을 보낸 순서로 주고, 다른 창고나 다른 공장으로 물으면 섞이지 않는다', async () => {
      const both = await incoming('V', 'X');
      expect(both).toEqual([await onScreen('V'), await onScreen('X')]);
      expect(both[1][2]).toBeGreaterThan(0);
      const elsewhere = async (query: object): Promise<number[]> =>
        (await read('replenishment-requests/incoming', { ...at(), itemIds: Number(fx.items.X), ...query })).items.map((row: { incomingQty: number }) => row.incomingQty);
      expect(await elsewhere({ productionWarehouseId: Number(w.GEN.warehouseId) })).toEqual([0]);
      expect(await elsewhere({ plantId: Number(await fx.plant('P9')) })).toEqual([0]);
    });
  });
});
