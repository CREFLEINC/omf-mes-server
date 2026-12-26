/**
 * 생산창고 입고 때 줄마다 위치까지 받는다(사용자 승인 2026-12-26) — 위치를 실은 줄은 이동 중에서 그 위치 재고로 바로 서고
 * 적치 지시가 없다. 싣지 않은 줄은 종전대로 적치 대기 + 지시다.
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

const PREFIX = `RPL${randomUUID().slice(0, 6)}`;

type LineExtra = { receivedQty?: number; putawayLocationId?: number; confirmUndesignated?: boolean };

describe('생산창고 입고 줄 위치 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  let staging: bigint;
  let shelfOff: bigint;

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
    staging = await fx.systemLocation(w.PROD.warehouseId, 'PUTAWAY_STAGING');
    shelfOff = (await prisma.location.create({
      data: { warehouse_id: w.PROD.warehouseId, location_code: `${PREFIX}-PROD-OFF`, location_name: '끔', location_type_code: 'DEFAULT', is_active: false },
    })).location_id;
    // X 만 선반(PROD)의 보관 품목이다 — 나머지 품목에게 그 선반은 「지정 위치가 아님」이다.
    await prisma.location_item.create({ data: { location_id: w.PROD.locationId, item_id: fx.items.X } });
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    for (const item of ['X', 'Y', 'Z', 'W'] as const) {
      await fx.stock(w.MAT, item, 200);
      await fx.stock(w.GEN, item, 200);
    }
  });

  afterAll(async () => {
    await prisma.putaway_task.deleteMany({ where: { location_putaway_task_from_location_idTolocation: { warehouse: { warehouse_code: { startsWith: PREFIX } } } } });
    await prisma.shopfloor_receipt_line.updateMany({ where: { putaway_location: { warehouse: { warehouse_code: { startsWith: PREFIX } } } }, data: { putaway_location_id: null } });
    await prisma.location_item.deleteMany({ where: { location: { warehouse: { warehouse_code: { startsWith: PREFIX } } } } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    await fx.cleanup();
    await app.close();
  });

  /** 보충 요청 → 피킹 → 출고 확정(줄은 품목마다 하나). 출고 응답을 낸다. */
  async function ship(items: ItemKey[], qty: number, source: Place = w.MAT): Promise<{ goodsIssueId: number; inTransit: boolean }> {
    for (const item of items) await fx.manage(w.PROD.warehouseId, item, source.warehouseId);
    const created = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: items.map((item) => ({ item, qty, source: source.warehouseId })) }).expect(201);
    const requestId = BigInt(created.body.requests[0].materialIssueRequestId);
    const requestLines = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId }, orderBy: { line_no: 'asc' } });
    const picked = [];
    for (const requestLine of requestLines) {
      const line = await fx.pickingLineFor(requestLine.material_issue_request_line_id);
      await prisma.picking_line.update({ where: { picking_line_id: line.picking_line_id }, data: { picked_qty: qty, planned_qty: qty } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: line.lot_id, location_id: line.location_id }, data: { picked_qty: { increment: qty } } });
      picked.push(line);
    }
    const [order] = await fx.pickings(requestId);
    const res = await request(app.getHttpServer())
      .post('/api/logistics/goods-issues')
      .set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(order.picking_order_id),
        sourceWarehouseId: Number(order.warehouse_id), issuedAt: new Date().toISOString(), postImmediately: true,
        businessDate: '2026-11-05', occurredAt: new Date().toISOString(),
        lines: picked.map((line) => ({
          pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: qty,
          uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id),
        })),
      })
      .expect(201);
    return res.body.goodsIssue;
  }

  /** M-01-09 수령 — `extra(품목)` 이 그 줄에 얹을 칸을 낸다. */
  async function receive(goodsIssueId: number, extra: (item: ItemKey) => LineExtra, status: number) {
    const issued = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId }, orderBy: { line_no: 'asc' } });
    const itemOf = (itemId: bigint) => (Object.keys(fx.items) as ItemKey[]).find((key) => fx.items[key] === itemId) as ItemKey;
    const res = await request(app.getHttpServer())
      .post('/api/logistics/shopfloor-receipts')
      .set('Cookie', fx.mobileCookie)
      .set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', `${PREFIX}-WK`)
      .send({
        goodsIssueId, destinationLocationId: Number(staging), businessDate: '2026-11-06',
        receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: issued.map((l) => {
          const more = extra(itemOf(l.item_id));
          const issuedQty = l.issue_qty.toNumber();
          return {
            goodsIssueLineId: Number(l.goods_issue_line_id), itemId: Number(l.item_id), lotId: Number(l.lot_id), uomId: Number(l.uom_id),
            issuedQty, receivedQty: issuedQty, ...((more.receivedQty ?? issuedQty) === issuedQty ? {} : { varianceReasonCode: 'DAMAGED_IN_TRANSIT' }), ...more,
          };
        }),
      })
      .expect(status);
    return res.body as {
      shopfloorReceipt: { shopfloorReceiptId: number; versionNo: number; putawayTaskIds: number[]; lines: { itemId: number; putawayLocationId: number | null; putawayLocationCode: string | null }[] };
      errors: { field: string; code: string; message: string }[];
    };
  }
  const toShelf = (locationId: bigint, confirmUndesignated?: boolean) => () =>
    ({ putawayLocationId: Number(locationId), ...(confirmUndesignated === undefined ? {} : { confirmUndesignated }) });
  /** 그 자리의 품목 재고 — 재고 상태마다 보유. */
  const at = async (locationId: bigint, item: ItemKey) => {
    const rows = await prisma.inventory_balance.groupBy({
      by: ['inventory_status_code'], where: { location_id: locationId, item_id: fx.items[item], on_hand_qty: { gt: 0 } }, _sum: { on_hand_qty: true },
    });
    return Object.fromEntries(rows.map((r) => [r.inventory_status_code, r._sum.on_hand_qty?.toNumber() ?? 0]));
  };
  const cancel = async (shopfloorReceiptId: number, status: number) => {
    const { version_no } = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: shopfloorReceiptId } });
    return (await request(app.getHttpServer())
      .post(`/api/logistics/shopfloor-receipts/${shopfloorReceiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', randomUUID())
      .send({ versionNo: version_no, cancelReason: '잘못 받음' })
      .expect(status)).body as { errors?: { code: string }[] };
  };

  let shelved: number;

  it('⭐ 위치를 실은 줄은 이동 중에서 그 위치 가용으로 서고 적치 지시가 없다', async () => {
    const issue = await ship(['X'], 30);
    expect(issue.inTransit).toBe(true);
    expect(await at(staging, 'X')).toEqual({ IN_TRANSIT: 30 });

    const body = await receive(issue.goodsIssueId, toShelf(w.PROD.locationId), 201);
    shelved = body.shopfloorReceipt.shopfloorReceiptId;

    expect(body.shopfloorReceipt.putawayTaskIds).toEqual([]);
    expect(body.shopfloorReceipt.lines).toEqual([expect.objectContaining({ putawayLocationId: Number(w.PROD.locationId), putawayLocationCode: `${PREFIX}-PROD-01` })]);
    expect(await at(w.PROD.locationId, 'X')).toEqual({ AVAILABLE: 30 });
    expect(await at(staging, 'X')).toEqual({});
  });

  it('⭐ 실은 줄과 안 실은 줄이 섞이면 안 실은 줄만 적치 대기로 들어와 적치 지시가 선다', async () => {
    const issue = await ship(['X', 'Y'], 10);

    const body = await receive(issue.goodsIssueId, (item) => (item === 'X' ? { putawayLocationId: Number(w.PROD.locationId) } : {}), 201);

    expect(body.shopfloorReceipt.lines.map((line) => line.putawayLocationId)).toEqual([Number(w.PROD.locationId), null]);
    const tasks = await prisma.putaway_task.findMany({ where: { putaway_task_id: { in: body.shopfloorReceipt.putawayTaskIds.map(BigInt) } } });
    expect(tasks.map((task) => ({ item: task.item_id, from: task.from_location_id, qty: task.task_qty.toNumber() }))).toEqual([{ item: fx.items.Y, from: staging, qty: 10 }]);
    expect(await at(w.PROD.locationId, 'X')).toEqual({ AVAILABLE: 40 });
    expect(await at(staging, 'Y')).toEqual({ AVAILABLE: 10 });
  });

  it('⭐ 출고가 도착한 창고 밖 위치 · 적치 대기 자리 · 사용 중지 위치는 400 이고 아무것도 옮기지 않는다', async () => {
    const issue = await ship(['W'], 5);
    const rejected = async (locationId: bigint) => (await receive(issue.goodsIssueId, toShelf(locationId), 400)).errors;

    expect(await rejected(w.GEN.locationId)).toEqual([expect.objectContaining({ field: 'lines[0].putawayLocationId', code: 'INVALID', message: '이 출고가 도착한 창고의 위치가 아닙니다.' })]);
    expect(await rejected(staging)).toEqual([expect.objectContaining({ field: 'lines[0].putawayLocationId', code: 'STAGING' })]);
    expect(await rejected(shelfOff)).toEqual([expect.objectContaining({ field: 'lines[0].putawayLocationId', code: 'INACTIVE' })]);
    expect(await at(staging, 'W')).toEqual({ IN_TRANSIT: 5 });
    expect(await prisma.shopfloor_receipt.count({ where: { goods_issue_id: issue.goodsIssueId } })).toBe(0);
  });

  it('⭐ 지정 위치가 아니면 확인 없이는 409 이고, 확인하면 받고 그 위치의 보관 품목에 더한다', async () => {
    const issue = await ship(['Z'], 8);
    const designated = () => prisma.location_item.count({ where: { location_id: w.PROD.locationId, item_id: fx.items.Z } });

    const asked = await receive(issue.goodsIssueId, toShelf(w.PROD.locationId), 409);
    expect(asked.errors).toEqual([expect.objectContaining({ field: 'lines[0].confirmUndesignated', code: 'UNDESIGNATED_NEEDS_CONFIRM' })]);
    expect(await designated()).toBe(0);
    expect(await at(staging, 'Z')).toEqual({ IN_TRANSIT: 8 });

    await receive(issue.goodsIssueId, toShelf(w.PROD.locationId, true), 201);
    expect(await designated()).toBe(1);
    expect(await at(w.PROD.locationId, 'Z')).toEqual({ AVAILABLE: 8 });
  });

  it('받은 수량이 0 인 줄과 이동 중이 아닌 출고에는 위치를 실을 수 없다(400)', async () => {
    const nothing = await ship(['W'], 4);
    const zero = await receive(nothing.goodsIssueId, () => ({ receivedQty: 0, putawayLocationId: Number(w.PROD.locationId), confirmUndesignated: true }), 400);
    expect(zero.errors).toEqual([expect.objectContaining({ field: 'lines[0].putawayLocationId', code: 'INVALID', message: '받은 수량이 없는 줄에는 위치를 지정할 수 없습니다.' })]);

    // 자재 창고가 아닌 창고에서 보낸 출고는 확정 때 이미 적치 대기의 가용이다 — 옮기는 것은 적치의 일이다.
    const stocked = await ship(['X'], 6, w.GEN);
    expect(stocked.inTransit).toBe(false);
    const res = await receive(stocked.goodsIssueId, toShelf(w.PROD.locationId), 400);
    expect(res.errors).toEqual([expect.objectContaining({ field: 'lines[0].putawayLocationId', code: 'INVALID', message: '이 출고는 받으면서 위치를 지정할 수 없습니다. 받은 뒤 적치 메뉴에서 옮기세요.' })]);
    expect(await at(staging, 'X')).toEqual({ AVAILABLE: 6 });
  });

  it('⭐ 받은 재고가 그 위치에 그대로면 수령 취소로 이동 중에 돌아가고, 그 위치에서 빠졌으면 409 다', async () => {
    const [line] = await prisma.shopfloor_receipt_line.findMany({ where: { shopfloor_receipt_id: shelved } });
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-06', occurredAt: new Date(), transactionTypeCode: 'INVENTORY_ADJUSTMENT', transactionNo: `${PREFIX}-ADJ`,
      statusCode: 'POSTED', plantId: Number(fx.ids.p1), sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 1, idempotencyKey: `${PREFIX}-ADJ`,
      lines: [{
        itemId: Number(line.item_id), lotId: Number(line.lot_id), qty: 3, uomId: Number(line.uom_id), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(w.PROD.warehouseId), locationId: Number(w.PROD.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));
    expect((await cancel(shelved, 409)).errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED' })]);

    const issue = await ship(['W'], 7);
    await prisma.location_item.create({ data: { location_id: w.PROD.locationId, item_id: fx.items.W } });
    const kept = await receive(issue.goodsIssueId, toShelf(w.PROD.locationId), 201);
    await cancel(kept.shopfloorReceipt.shopfloorReceiptId, 200);
    expect(await at(w.PROD.locationId, 'W')).toEqual({});
    expect((await at(staging, 'W')).IN_TRANSIT).toBe(7 + 5 + 4);
  });
});
