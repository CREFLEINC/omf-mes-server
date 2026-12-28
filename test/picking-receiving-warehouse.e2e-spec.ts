/**
 * 받을 창고에서 보는 출고 요청(생산 창고 POP 「자재 창고에 요청」 · omf-mes-client#3140 · 사용자 결정 2026-12-28) — 보내는 창고와
 * 받는 창고가 같은 지시서를 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InTransitService } from '../src/inventory/in-transit/in-transit.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { beforeAlwaysOn } from './support/legacy-in-transit-issue';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `PRW${randomUUID().slice(0, 6)}`;
const ORDERS = '/api/logistics/picking-orders';

describe('받을 창고에서 보는 출고 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let plantId: bigint;
  const w: Record<string, Place> = {};
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('P1', 'Asia/Ho_Chi_Minh');
    w.PROD = await fx.warehouse(plantId, 'PROD');
    w.PROD2 = await fx.warehouse(plantId, 'PROD2');
    w.PROD3 = await fx.warehouse(plantId, 'PROD3');
    w.MAT = await fx.warehouse(plantId, 'MAT', 'MATERIAL');
    w.MAT2 = await fx.warehouse(plantId, 'MAT2', 'MATERIAL');
    await fx.department('D', [w.PROD.warehouseId, w.PROD2.warehouseId, w.PROD3.warehouseId]);
    for (const item of ['X', 'Y', 'Z'] as const) for (const place of [w.MAT, w.MAT2]) await fx.stock(place, item, 1_000);
    await terminal('popProd', 'POP', w.PROD);
    await terminal('popMat', 'POP', w.MAT);
    await terminal('popNone', 'POP', null);
    await terminal('pdaProd', 'MOBILE', w.PROD);
  }, 120_000);

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { goods_issue_line: { goods_issue: { warehouse: { plant_id: plantId } } } } });
    await fx.cleanup();
    await app.close();
  });

  describe('받을 창고 조건', () => {
    let toProd: number;
    let toProd2: number;
    let inside: number;

    beforeAll(async () => {
      toProd = (await ask('X', 10)).pickingOrderId;
      toProd2 = (await ask('Y', 10, { to: w.PROD2, from: w.MAT2 })).pickingOrderId;
      inside = await insideOrder();
    });

    it('⭐ 생산 창고 POP · PDA 는 자기 창고로 올 요청을 보고, 같은 창고 안의 지시서와 다른 창고로 갈 요청은 빠진다', async () => {
      for (const key of ['popProd', 'pdaProd']) {
        const ids = await idsOf(key, { toWarehouseId: Number(w.PROD.warehouseId) });
        expect(ids).toEqual([toProd]);
      }
      expect(await idsOf('popProd', { toWarehouseId: Number(w.PROD.warehouseId), warehouseId: Number(w.MAT2.warehouseId) })).toEqual([]);
    });

    it('조건을 안 보내면 지금처럼 자기 창고에서 나갈 지시서만이다', async () => {
      expect(await idsOf('popProd', {})).toEqual([inside]);
      expect(await idsOf('popMat', {})).toEqual([toProd]);
    });

    it('다른 창고를 받을 창고로 보내거나 창고 없는 단말이면 401 이다', async () => {
      await read('popProd', ORDERS, { toWarehouseId: Number(w.PROD2.warehouseId) }).expect(401);
      await read('popMat', ORDERS, { toWarehouseId: Number(w.PROD.warehouseId) }).expect(401);
      await read('popNone', ORDERS, { toWarehouseId: Number(w.PROD.warehouseId) }).expect(401);
    });

    it('⭐ 상세는 보내는 창고와 받는 창고 POP 이 모두 읽고, 자기와 상관없는 지시서는 401 이다', async () => {
      await read('popProd', `${ORDERS}/${toProd}`).expect(200);
      await read('popMat', `${ORDERS}/${toProd}`).expect(200);
      await read('popProd', `${ORDERS}/${toProd2}`).expect(401);
      await read('popMat', `${ORDERS}/${toProd2}`).expect(401);
    });
  });

  describe('수령 상태', () => {
    it('⭐ 보내면 이동 중, 일부 받으면 일부 수령, 다 받으면 수령 완료 — 수령을 취소하면 앞 상태로 돌아가고 두 창고가 같은 값을 본다', async () => {
      const { requestId, pickingOrderId } = await ask('X', 10);
      expect(await stateOf(pickingOrderId)).toEqual([null, null, 0]);

      const sent = await ship(requestId, 10);
      const issuedAt = (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: sent } })).issued_at.toISOString();
      expect(await stateOf(pickingOrderId)).toEqual(['IN_TRANSIT', issuedAt, expect.any(Number)]);
      await receive(sent, 4);
      const [state, , lateDays] = await stateOf(pickingOrderId);
      expect(state).toBe('PARTIAL');
      expect(lateDays).toBeGreaterThan(0);
      const last = await receive(sent, 6);
      expect(await stateOf(pickingOrderId)).toEqual(['RECEIVED', issuedAt, 0]);

      await cancelReceipt(last);
      expect((await stateOf(pickingOrderId))[0]).toBe('PARTIAL');
    });

    it('⭐ 나눠 보내는 요청은 지금까지 보낸 것을 다 받아도 일부 수령이고, 나머지를 다시 보내면 그 출고의 일시로 센다', async () => {
      const { requestId, pickingOrderId } = await ask('Y', 10);
      const first = await ship(requestId, 6);
      await receive(first, 6);
      expect(await stateOf(pickingOrderId)).toEqual(['PARTIAL', await issuedAtOf(first), 0]);

      const second = await ship(requestId, 4);
      expect(await stateOf(pickingOrderId)).toEqual(['PARTIAL', await issuedAtOf(second), expect.any(Number)]);
      await receive(second, 4);
      expect((await stateOf(pickingOrderId))[0]).toBe('RECEIVED');
    });

    it('이동 중을 쓰기 전에 보낸 출고와, 남은 양을 모두 처리한 출고는 수령 완료다. 취소 결재를 기다리는 출고는 아직 이동 중이다', async () => {
      const legacy = await ask('Z', 5);
      await beforeAlwaysOn(prisma, w.MAT.warehouseId, () => ship(legacy.requestId, 5));
      expect((await stateOf(legacy.pickingOrderId))[0]).toBe('RECEIVED');

      const returned = await ask('Z', 5);
      const sent = await ship(returned.requestId, 5);
      await prisma.goods_issue.update({ where: { goods_issue_id: sent }, data: { status_code: 'CANCEL_REQUESTED' } });
      expect((await stateOf(returned.pickingOrderId))[0]).toBe('IN_TRANSIT');
      await prisma.goods_issue.update({ where: { goods_issue_id: sent }, data: { status_code: 'POSTED' } });
      const { goods_issue_line_id, inventory_transaction_line_id } = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: sent } });
      const resolution = await prisma.in_transit_resolution.create({
        data: { goods_issue_line_id, resolution_code: 'RETURN_TO_SENDER', qty: 5, reason: '되돌림', status_code: 'PENDING_APPROVAL' },
      });
      expect((await stateOf(returned.pickingOrderId))[0]).toBe('IN_TRANSIT');
      await prisma.in_transit_resolution.update({
        where: { in_transit_resolution_id: resolution.in_transit_resolution_id }, data: { status_code: 'DONE', resolved_at: new Date(), inventory_transaction_line_id },
      });
      expect((await stateOf(returned.pickingOrderId))[0]).toBe('RECEIVED');
    });
  });

  describe('상세 품목의 보낸 수량과 받은 수량', () => {
    const itemOf = async (key: string, pickingOrderId: number) => {
      const { body } = await read(key, `${ORDERS}/${pickingOrderId}`).expect(200);
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders/{pickingOrderId}');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      const { issuedQty, receivedQty, inTransitQty, inTransitLots } = body.items[0];
      return { issuedQty, receivedQty, inTransitQty, inTransitLots };
    };
    const lotsOf = async (goodsIssueId: number, qty: number) => {
      const line = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: goodsIssueId }, include: { lot: true } });
      return [{ lotId: Number(line.lot_id), lotNo: line.lot.lot_no, qty }];
    };

    it('⭐ 나눠 보낸 출고를 더하고, 안 받은 양은 이동 중 재고 조회와 같다. 두 창고가 같은 수량을 본다', async () => {
      const { requestId, pickingOrderId } = await ask('Y', 10);
      expect(await itemOf('popProd', pickingOrderId)).toEqual({ issuedQty: 0, receivedQty: 0, inTransitQty: 0, inTransitLots: [] });

      const first = await ship(requestId, 6);
      await receive(first, 6);
      const second = await ship(requestId, 4);
      const receipt = await receive(second, 1);
      const item = await itemOf('popProd', pickingOrderId);
      expect(item).toEqual({ issuedQty: 10, receivedQty: 7, inTransitQty: 3, inTransitLots: await lotsOf(second, 3) });
      expect(await itemOf('popMat', pickingOrderId)).toEqual(item);
      const { goods_issue_no } = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: second } });
      const moving = await app.get(InTransitService).list({ plantId: Number(plantId), documentNo: goods_issue_no });
      expect((moving.items as { inTransitQty: number }[]).map((row) => row.inTransitQty)).toEqual([3]);

      await cancelReceipt(receipt);
      expect(await itemOf('popProd', pickingOrderId)).toMatchObject({ receivedQty: 6, inTransitQty: 4 });
    });

    it('재생재로 보낸 양은 요청한 신재 품목에 든다', async () => {
      const { requestId, pickingOrderId } = await ask('X', 10);
      const sent = await ship(requestId, 10);
      await prisma.goods_issue_line.updateMany({ where: { goods_issue_id: sent }, data: { item_id: fx.items.Z } });
      expect(await itemOf('popProd', pickingOrderId)).toMatchObject({ issuedQty: 10, inTransitQty: 10 });
    });

    it('같은 창고 안의 라인 출고는 받을 것이 없어 null 이다', async () => {
      const order = await prisma.picking_order.findFirstOrThrow({ where: { picking_order_no: `${PREFIX}-PK-IN` } });
      expect(await itemOf('popProd', Number(order.picking_order_id))).toEqual({ issuedQty: null, receivedQty: null, inTransitQty: null, inTransitLots: [] });
    });
  });

  describe('수령 상태로 거르기 · 건수 · 순서', () => {
    const id: Record<string, number> = {};

    beforeAll(async () => {
      const today = localDate(new Date(), 'Asia/Ho_Chi_Minh');
      const order = async (name: string, qty: number, sent: number, received: number, businessDate = today) => {
        const { requestId, pickingOrderId } = await ask('X', qty, { to: w.PROD3 });
        id[name] = pickingOrderId;
        if (sent === 0) return;
        const goodsIssueId = await ship(requestId, sent, businessDate);
        if (received > 0) await receive(goodsIssueId, received);
      };
      // 많이 늦은 것을 먼저 만든다 — 늦은 날 수로 가르지 않으면 나중에 만든 것이 앞에 온다.
      await order('latest', 10, 10, 4, '2026-11-05');
      await order('received', 10, 10, 10);
      await order('late', 10, 10, 0, '2026-12-01');
      await order('split', 10, 6, 0);
      await order('moving', 10, 10, 0);
      await order('open', 10, 0, 0);
    }, 120_000);

    it.each([
      ['NOT_RECEIVED', ['late', 'latest', 'moving', 'open', 'split']],
      ['IN_TRANSIT', ['late', 'moving', 'split']],
      ['PARTIAL', ['latest']],
      ['RECEIVED', ['received']],
      ['OPEN', ['open', 'split']],
      ['DONE', ['late', 'latest', 'moving', 'received']],
    ])('진행 상태 %s', async (progress, expected) => {
      expect((await names({ progress })).sort()).toEqual(expected);
    });

    it('⭐ 건수는 진행 상태만 빼고 센다 — 나눠 보내는 요청은 출고 전과 이동 중에 함께 들고, 다른 조건은 그대로 걸린다', async () => {
      const body = await list({ progress: 'RECEIVED', withProgressCounts: true, size: 1 });
      expect(body.progressCounts).toEqual({ NOT_RECEIVED: 5, OPEN: 2, IN_TRANSIT: 3, PARTIAL: 1 });
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders');
      expect(validate(body) ? [] : validate.errors).toEqual([]);
      expect((await list({ q: '없는 품목', withProgressCounts: true })).progressCounts).toEqual({ NOT_RECEIVED: 0, OPEN: 0, IN_TRANSIT: 0, PARTIAL: 0 });
      expect((await list({})).progressCounts).toBeUndefined();
    });

    it('⭐ 납기순은 수령이 많이 늦은 것부터 맨 앞에 둔다', async () => {
      const ordered = await names({ progress: 'NOT_RECEIVED', sort: 'due' });
      expect(ordered.slice(0, 2)).toEqual(['latest', 'late']);
      expect(ordered.slice(2, 4).sort()).toEqual(['open', 'split']);
      expect(ordered[4]).toBe('moving');
    });

    async function list(query: object) {
      const res = await request(app.getHttpServer()).get(ORDERS).query({ toWarehouseId: Number(w.PROD3.warehouseId), size: 100, ...query }).set('Cookie', fx.cookie).expect(200);
      return res.body as { items: { pickingOrderId: number }[]; progressCounts?: Record<string, number> };
    }
    const names = async (query: object) =>
      (await list(query)).items.map((row) => Object.keys(id).find((name) => id[name] === row.pickingOrderId));
  });

  /** 받는 창고 POP 이 본 수령 상태 — 보내는 창고 POP 도 같은 값을 본다. */
  async function stateOf(pickingOrderId: number): Promise<unknown[]> {
    const seen = async (key: string, query: object) => {
      const res = await read(key, ORDERS, { size: 100, ...query }).expect(200);
      const row = res.body.items.find((item: { pickingOrderId: number }) => item.pickingOrderId === pickingOrderId);
      return [row.receiptStateCode, row.issuedAt, row.receiptLateDays];
    };
    const receiving = await seen('popProd', { toWarehouseId: Number(w.PROD.warehouseId) });
    expect(await seen('popMat', {})).toEqual(receiving);
    return receiving;
  }
  const issuedAtOf = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).issued_at.toISOString();

  async function ship(requestId: bigint, qty: number, businessDate?: string): Promise<number> {
    await fx.pick(requestId, qty);
    return (await fx.issue(requestId, qty, 201, businessDate)).body.goodsIssue.goodsIssueId as number;
  }

  /** 남은 양 가운데 `qty` 만 받는다. 수령 id 를 낸다. */
  async function receive(goodsIssueId: number, qty: number): Promise<number> {
    const line = await prisma.goods_issue_line.findFirstOrThrow({
      where: { goods_issue_id: goodsIssueId },
      include: { shopfloor_receipt_line: { where: { shopfloor_receipt: { status_code: { not: 'CANCELLED' } } } } },
    });
    const left = line.shopfloor_receipt_line.reduce((rest, row) => rest - row.received_qty.toNumber(), line.issue_qty.toNumber());
    const res = await request(app.getHttpServer()).post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        businessDate: '2026-12-02', receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: [{
          goodsIssueLineId: Number(line.goods_issue_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), uomId: Number(line.uom_id),
          issuedQty: left, receivedQty: qty, ...(qty === left ? {} : { varianceReasonCode: 'DAMAGED_IN_TRANSIT' }),
        }],
      }).expect(201);
    return res.body.shopfloorReceipt.shopfloorReceiptId;
  }

  async function cancelReceipt(shopfloorReceiptId: number): Promise<void> {
    const { version_no } = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: shopfloorReceiptId } });
    await request(app.getHttpServer()).post(`/api/logistics/shopfloor-receipts/${shopfloorReceiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: version_no, cancelReason: '잘못 받음' }).expect(200);
  }

  /** 생산 창고가 자재 창고에 요청한다 — 지시서가 난다. */
  async function ask(item: ItemKey, qty: number, { to = w.PROD, from = w.MAT }: { to?: Place; from?: Place } = {}) {
    await fx.manage(to.warehouseId, item, from.warehouseId);
    const made = await fx.create({ productionWarehouseId: to.warehouseId, lines: [{ item, qty, source: from.warehouseId }] }).expect(201);
    const requestId = BigInt(made.body.requests[0].materialIssueRequestId);
    const order = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });
    return { requestId, pickingOrderId: Number(order.picking_order_id) };
  }

  /** 생산 창고 안에서 라인으로 내보내는 지시서 — 보낼 창고와 받을 창고가 같다. */
  async function insideOrder(): Promise<number> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-IN`, status_code: 'REGISTERED', source_warehouse_id: w.PROD.warehouseId, destination_location_id: w.PROD.locationId,
        released_at: new Date(), request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT',
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items.X, requested_qty: 10, uom_id: fx.ids.uom }] },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-IN`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: w.PROD.warehouseId, status_code: 'REGISTERED',
      },
    });
    return Number(order.picking_order_id);
  }

  async function terminal(key: string, type: 'POP' | 'MOBILE', place: Place | null): Promise<void> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${key}`, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: place?.warehouseId ?? null },
    });
    tokens[key] = app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) });
  }

  function read(key: string, path: string, query: object = {}) {
    return request(app.getHttpServer()).get(path).query(query).set('Authorization', `Bearer ${tokens[key]}`);
  }

  async function idsOf(key: string, query: object): Promise<number[]> {
    const res = await read(key, ORDERS, { size: 100, ...query }).expect(200);
    return res.body.items.map((row: { pickingOrderId: number }) => row.pickingOrderId);
  }
});
