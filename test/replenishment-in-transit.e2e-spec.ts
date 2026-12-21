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
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RIT${randomUUID().slice(0, 6)}`;

describe('보충 출고 이동 중 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const gi: Record<string, number> = {};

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
    for (const item of ['X', 'Y', 'Z'] as const) {
      await fx.stock(w.MAT, item, 100);
      await fx.stock(w.GEN, item, 100);
    }
  });

  afterAll(async () => {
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
});
