/**
 * 창고 간 수불 — 품목 목록(B1 · 사용자 결정 2026-12-20 · 2026-12-21). 자재 → 생산 보충 출고와 생산 → 자재 반납을 품목마다 맞춰 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { lateWorkingDays } from '../src/core/calendar/issue-work-date';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `WMV${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';
const BASE = '/api/logistics/warehouse-movements';

interface Item { itemCode: string; issuedQty: number; receivedQty: number; issueInTransitQty: number; differenceQty: number; returnedQty: number; returnReceivedQty: number; resultCode: string }

describe('창고 간 수불 — 품목 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  let lossRouteId: bigint;
  let today: string;
  let lostLine: { goodsIssueId: number };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    fx.ids.p2 = await fx.plant('P2');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    w.MAT2 = await fx.warehouse(fx.ids.p1, 'MAT2', 'MATERIAL');
    w.GEN = await fx.warehouse(fx.ids.p1, 'GEN');
    await fx.department('D', [w.PROD.warehouseId]);
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-07', 'M-01-10', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    lossRouteId = await seedRoute(prisma, 'INVENTORY_ADJUSTMENT', [fx.ids.user]);
    for (const item of ['X', 'Y', 'Z', 'W'] as const) await fx.stock(w.MAT, item, 100);
    await fx.stock(w.MAT2, 'V', 100);
    await fx.stock(w.GEN, 'Y', 30);
    await fx.stock(w.PROD, 'Z', 30);
    today = localDate(new Date(), (await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } })).timezone_code);
    await ledger({ to: w.PROD }, 'X', 30, '2026-10-31', 'STOCK_DIRECT_REGISTRATION');
    await story();
  }, 120_000);

  afterAll(async () => {
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    const loss = { approval_type_code: 'INVENTORY_ADJUSTMENT', target_type_code: 'IN_TRANSIT_RESOLUTION' };
    await prisma.approval_step.deleteMany({ where: { approval_request: loss } });
    await prisma.approval_request.deleteMany({ where: loss });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    const transfer = { stock_transfer: { stock_transfer_no: { not: '' }, from_warehouse_id: { in: [w.PROD.warehouseId] } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  const switchTo = async (on: boolean) => {
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1, policy_code: 'REPLENISHMENT_IN_TRANSIT' } });
    if (on) {
      await prisma.operation_policy.create({
        data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: true, effective_from: new Date('2026-01-01') },
      });
    }
  };
  /**
   * 원장에 바로 적는 증감 — 시작 재고(도착만) · W/O 출고와 재고 조정(출발만). 출발이면 그 창고 · 품목의 가용 LOT 에서 뺀다.
   */
  async function ledger(side: { to?: Place; from?: Place }, item: ItemKey, qty: number, businessDate: string, transactionTypeCode: string): Promise<void> {
    const place = (side.to ?? side.from) as Place;
    const balance = side.from === undefined ? null : await prisma.inventory_balance.findFirstOrThrow({
      where: { warehouse_id: place.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE', on_hand_qty: { gte: qty } },
    });
    const lotId = balance?.lot_id ?? (await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-OPEN-${randomUUID().slice(0, 6)}`, item_id: fx.items[item], lot_type_code: 'MATERIAL', plant_id: fx.ids.p1,
        initial_qty: qty, uom_id: fx.ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
      },
    })).lot_id;
    const at = { warehouseId: Number(place.warehouseId), locationId: Number(balance?.location_id ?? place.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' };
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate, occurredAt: new Date(), transactionTypeCode, transactionNo: `${PREFIX}-${randomUUID().slice(0, 8)}`, statusCode: 'POSTED',
      plantId: Number(fx.ids.p1), sourceDocumentTypeCode: transactionTypeCode, sourceDocumentId: 1, idempotencyKey: `${PREFIX}-${randomUUID()}`,
      createdBy: Number(fx.ids.user),
      lines: [{
        itemId: Number(fx.items[item]), lotId: Number(lotId), qty, uomId: Number(fx.ids.uom), ownershipTypeCode: 'OWNED',
        ...(side.to === undefined ? { from: at } : { to: at }),
      }],
    }));
  }

  /** 보충 요청 → 피킹 → 출고(보낸 업무일). 출고 id. */
  async function ship(item: ItemKey, qty: number, businessDate = DAY, source = w.MAT): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, source.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: source.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty, 201, businessDate)).body.goodsIssue.goodsIssueId as number;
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
  /** 생산 창고 → 자재 창고 반납(보낸 업무일 DAY). 받은 양을 주면 도착까지. */
  async function giveBack(item: ItemKey, qty: number, arrived?: number, to = w.MAT): Promise<void> {
    const balance = await prisma.inventory_balance.findFirstOrThrow({
      where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE', on_hand_qty: { gte: qty } },
    });
    const res = await request(app.getHttpServer())
      .post('/api/logistics/stock-transfers')
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(w.PROD.warehouseId), toWarehouseId: Number(to.warehouseId), businessDate: DAY, occurredAt: new Date().toISOString(),
        lines: [{ itemId: Number(fx.items[item]), lotId: Number(balance.lot_id), requestedQty: qty, uomId: Number(balance.uom_id), fromLocationId: Number(balance.location_id), toLocationId: Number(to.locationId) }],
      })
      .expect(201);
    if (arrived === undefined) return;
    await request(app.getHttpServer())
      .post(`/api/logistics/stock-transfers/${res.body.stockTransfer.stockTransferId}:arrive`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: [{ stockTransferLineId: res.body.lines[0].stockTransferLineId, receivedQty: arrived }] })
      .expect(200);
  }
  async function settle(goodsIssueId: number, resolutionCode: 'LOST' | 'RETURN_TO_SENDER', qty: number): Promise<void> {
    const [line] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId } });
    const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } });
    await request(app.getHttpServer())
      .post(`${BASE}/differences:resolve`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        documentTypeCode: 'GOODS_ISSUE', documentLineId: Number(line.goods_issue_line_id), versionNo: issue.version_no, resolutionCode, qty,
        reason: `${PREFIX} 처리`, businessDate: DAY, occurredAt: new Date().toISOString(),
      })
      .expect(201);
  }

  /**
   * X 수량 차이 — 10 보내 8 받음 · 오늘 5 보냄(이동 중) · 3 반납 받음. Y 수령 지연 — 4 안 받음 · 3 은 보낸 창고로 되돌림.
   * Z 반납 입고 지연 — 3 보내 3 받음 · 2 반납 안 받음. W 이동 중 — 오늘 6 보냄. V 일치 — 켜기 전 출고(수령 기록 없음 · 자재 창고 2) ·
   * 다 되돌린 이동 중 출고. 자재 창고가 아닌 창고에서 보낸 출고 · 생산 창고에서 자재 창고가 아닌 창고로 보낸 이동은 세지 않는다(Y · X).
   */
  async function story(): Promise<void> {
    await switchTo(true);
    await receive(await ship('X', 10), 8);
    await ship('X', 5, today);
    await giveBack('X', 3, 3);
    await giveBack('X', 1, undefined, w.GEN);
    await ship('Y', 4);
    await settle(await ship('Y', 3), 'RETURN_TO_SENDER', 3);
    await ship('Y', 2, DAY, w.GEN);
    await receive(await ship('Z', 3), 3);
    await giveBack('Z', 2);
    lostLine = { goodsIssueId: await ship('W', 6, today) };
    await switchTo(false);
    await ship('V', 5, DAY, w.MAT2);
    await switchTo(true);
    await settle(await ship('V', 2, DAY, w.MAT2), 'RETURN_TO_SENDER', 2);
  }

  const list = async (query: Record<string, unknown> = {}, status = 200, cookie = fx.replenishmentCookie) =>
    (await request(app.getHttpServer()).get(BASE)
      .query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today, ...query }).set('Cookie', cookie).expect(status)).body;
  const code = async (item: ItemKey) => (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items[item] } })).item_code;
  const row = async (item: ItemKey, values: Omit<Item, 'itemCode'>) => ({ itemCode: await code(item), ...values });
  const counts = (values: Partial<Record<string, number>>) => ({ MATCHED: 0, IN_TRANSIT: 0, RECEIPT_LATE: 0, RETURN_LATE: 0, QTY_DIFFERENCE: 0, ...values });

  it('⭐ 품목마다 출고 · 수령 · 이동 중 · 차이 · 반납 · 입고와 결과 — 나쁜 결과부터, 결과별 품목 수', async () => {
    const body = await list();
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/warehouse-movements');
    expect(validate(body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(body.items).toEqual([
      expect.objectContaining(await row('X', { issuedQty: 15, receivedQty: 8, issueInTransitQty: 5, differenceQty: 2, returnedQty: 3, returnReceivedQty: 3, resultCode: 'QTY_DIFFERENCE' })),
      expect.objectContaining(await row('Y', { issuedQty: 7, receivedQty: 0, issueInTransitQty: 4, differenceQty: 0, returnedQty: 0, returnReceivedQty: 0, resultCode: 'RECEIPT_LATE' })),
      expect.objectContaining(await row('Z', { issuedQty: 3, receivedQty: 3, issueInTransitQty: 0, differenceQty: 0, returnedQty: 2, returnReceivedQty: 0, resultCode: 'RETURN_LATE' })),
      expect.objectContaining(await row('W', { issuedQty: 6, receivedQty: 0, issueInTransitQty: 6, differenceQty: 0, returnedQty: 0, returnReceivedQty: 0, resultCode: 'IN_TRANSIT' })),
      expect.objectContaining(await row('V', { issuedQty: 7, receivedQty: 5, issueInTransitQty: 0, differenceQty: 0, returnedQty: 0, returnReceivedQty: 0, resultCode: 'MATCHED' })),
    ]);
    expect(body.resultCounts).toEqual(counts({ QTY_DIFFERENCE: 1, RECEIPT_LATE: 1, RETURN_LATE: 1, IN_TRANSIT: 1, MATCHED: 1 }));
    expect(body.page).toMatchObject({ total: 5 });
  });

  it('결과 · 품목으로 거르고 쪽을 나눈다 — 결과별 품목 수는 결과 조건을 빼고 센다', async () => {
    const late = await list({ resultCode: 'RECEIPT_LATE' });
    expect(late.items.map((i: Item) => i.itemCode)).toEqual([await code('Y')]);
    expect(late.resultCounts).toEqual(counts({ QTY_DIFFERENCE: 1, RECEIPT_LATE: 1, RETURN_LATE: 1, IN_TRANSIT: 1, MATCHED: 1 }));
    expect(late.page).toMatchObject({ total: 1 });
    const one = await list({ itemId: Number(fx.items.Z) });
    expect(one.items.map((i: Item) => i.itemCode)).toEqual([await code('Z')]);
    expect(one.resultCounts).toEqual(counts({ RETURN_LATE: 1 }));
    const second = await list({ size: 2, page: 2 });
    expect(second.items.map((i: Item) => i.itemCode)).toEqual([await code('Z'), await code('W')]);
  });

  it('보낸 업무일 기간 · 자재 창고 · 생산 창고로 거른다', async () => {
    const day = await list({ dateTo: DAY });
    const x = await code('X');
    expect(day.items.find((i: Item) => i.itemCode === x)).toMatchObject({ issuedQty: 10, issueInTransitQty: 0, differenceQty: 2 });
    expect(day.items.map((i: Item) => i.itemCode)).not.toContain(await code('W'));
    expect((await list({ materialWarehouseId: Number(w.MAT2.warehouseId) })).items.map((i: Item) => i.itemCode)).toEqual([await code('V')]);
    expect((await list({ materialWarehouseId: Number(w.MAT.warehouseId) })).items.map((i: Item) => i.itemCode)).not.toContain(await code('V'));
    expect((await list({ productionWarehouseId: Number(w.GEN.warehouseId) })).items).toEqual([]);
    expect((await list({ productionWarehouseId: Number(w.PROD.warehouseId) })).page).toMatchObject({ total: 5 });
  });

  it('⭐ 결재를 기다리는 분실도 수량 차이다 — 그 양은 이동 중에서 빠진다', async () => {
    await settle(lostLine.goodsIssueId, 'LOST', 1);
    const [w6] = (await list({ itemId: Number(fx.items.W) })).items;
    expect(w6).toMatchObject({ issueInTransitQty: 5, differenceQty: 1, resultCode: 'QTY_DIFFERENCE' });
  });

  it('⭐ 수령을 취소하면 받은 양에서 빠지고 다시 이동 중이다', async () => {
    const receipt = await receive(lostLine.goodsIssueId, 5);
    expect((await list({ itemId: Number(fx.items.W) })).items[0]).toMatchObject({ receivedQty: 5, issueInTransitQty: 0, differenceQty: 1 });
    const { version_no } = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receipt } });
    await request(app.getHttpServer()).post(`/api/logistics/shopfloor-receipts/${receipt}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID()).send({ versionNo: version_no, cancelReason: '잘못 받음' }).expect(200);
    expect((await list({ itemId: Number(fx.items.W) })).items[0]).toMatchObject({ receivedQty: 0, issueInTransitQty: 5, differenceQty: 1 });
  });

  it('다른 공장으로 조회하면 이 공장의 출고 · 반납은 없다', async () => {
    const other = await list({ plantId: Number(fx.ids.p2) });
    expect(other.items).toEqual([]);
    expect(other.resultCounts).toEqual(counts({}));
  });

  it('기간이 거꾸로이거나 92일을 넘으면 400 RANGE · 없는 공장 400 · 권한이 없으면 403', async () => {
    expect((await list({ dateFrom: today, dateTo: DAY }, 400)).errors[0]).toMatchObject({ code: 'RANGE' });
    // 1/1 ~ 4/2 는 양 끝을 넣어 92일이다.
    expect((await list({ dateFrom: '2026-01-01', dateTo: '2026-04-03' }, 400)).errors[0]).toMatchObject({ code: 'RANGE' });
    await list({ dateFrom: '2026-01-01', dateTo: '2026-04-02' });
    await list({ plantId: 999999999 }, 400);
    await list({}, 403, fx.cookie);
  });

  describe('품목 상세(B2)', () => {
    const detail = async (item: ItemKey, query: Record<string, unknown> = {}, status = 200) =>
      (await request(app.getHttpServer()).get(`${BASE}/${Number(fx.items[item])}`)
        .query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today, ...query }).set('Cookie', fx.replenishmentCookie).expect(status)).body;
    interface Doc { documentTypeCode: string; directionCode: string; sentQty: number; statusCode: string; businessDate: string; [key: string]: unknown }

    beforeAll(async () => {
      // 생산 창고에서 W/O 로 나간 양(출고 4 · 오늘 2) · 재고 조정 1.
      await ledger({ from: w.PROD }, 'X', 4, DAY, 'GOODS_ISSUE');
      await ledger({ from: w.PROD }, 'X', 2, today, 'GOODS_ISSUE');
      await ledger({ from: w.PROD }, 'X', 1, DAY, 'INVENTORY_ADJUSTMENT');
      // 받기 전에 남은 2 를 모두 분실로 올린 V — 남은 양은 없어도 차이다.
      await settle(await ship('V', 2, DAY, w.MAT2), 'LOST', 2);
    });

    it('⭐ 생산 창고 재고 흐름 — 시작 30 + 수령 8 − 현장 출고 6 − 반납 3 + 기타 −2 = 계산 27 = 시스템 27, 이동 중 7', async () => {
      const body = await detail('X');
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/warehouse-movements/{itemId}');
      expect(validate(body)).toBe(true);
      expect(validate.errors ?? []).toEqual([]);
      // 기타 −2 = 일반 창고로 보낸 이동 1 + 재고 조정 1. 이동 중 7 = 덜 받은 2 + 오늘 보낸 5.
      expect(body.stock).toEqual({
        openingQty: 30, receivedQty: 8, productionIssuedQty: 6, returnedQty: 3, otherQty: -2, calculatedQty: 27, systemQty: 27, differenceQty: 0, inTransitQty: 7,
      });
      expect(body.item).toMatchObject({ itemCode: await code('X'), issuedQty: 15, receivedQty: 8, differenceQty: 2, resultCode: 'QTY_DIFFERENCE' });
    });

    it('기간 끝이 오늘이 아니면 그 뒤 증감만큼 계산 재고와 시스템 재고가 다르다 · 생산 창고로 거른다', async () => {
      expect((await detail('X', { dateTo: DAY })).stock).toMatchObject({ productionIssuedQty: 4, calculatedQty: 29, systemQty: 27, differenceQty: -2 });
      // 시작 재고는 dateFrom 전날까지다 — 오늘부터면 DAY 의 증감이 시작 재고로 들어간다.
      expect((await detail('X', { dateFrom: today })).stock).toMatchObject({ openingQty: 29, receivedQty: 0, productionIssuedQty: 2, returnedQty: 0, otherQty: 0, calculatedQty: 27 });
      expect((await detail('X', { productionWarehouseId: Number(w.GEN.warehouseId) })).stock).toMatchObject({ openingQty: 0, systemQty: 0, inTransitQty: 0 });
      expect((await detail('X', { productionWarehouseId: Number(w.PROD.warehouseId) })).stock).toMatchObject({ calculatedQty: 27, systemQty: 27 });
    });

    it('⭐ 적용 전 출고는 확정한 날 수령으로 센다', async () => {
      // 이동 중 2 는 분실 결재를 기다리는 V — 결재가 끝나야 원장이 움직인다.
      expect((await detail('V')).stock).toMatchObject({ openingQty: 0, receivedQty: 5, calculatedQty: 5, systemQty: 5, inTransitQty: 2 });
    });

    it('⭐ 전표 줄 — 차이(남은 양 · 사유 · 수령 id) · 받음 · 이동 중 · 지연(근무일 수) · 결재 대기, 보낸 업무일 순', async () => {
      const x: Doc[] = (await detail('X')).documents;
      expect(x.map((d) => [d.businessDate, d.directionCode, d.sentQty])).toEqual(expect.arrayContaining([[DAY, 'ISSUE', 10], [DAY, 'RETURN', 3], [today, 'ISSUE', 5]]));
      expect(x).toHaveLength(3);
      expect(x[2]).toMatchObject({ businessDate: today, statusCode: 'IN_TRANSIT', receivedQty: null, lateDays: 0, shopfloorReceiptId: null });
      const short = x.find((d) => d.directionCode === 'ISSUE' && d.sentQty === 10) as Doc;
      const goodsIssueLine = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: short.documentLineId as number }, include: { goods_issue: true } });
      const receipt = await prisma.shopfloor_receipt.findFirstOrThrow({ where: { goods_issue_id: goodsIssueLine.goods_issue_id } });
      expect(short).toMatchObject({
        documentTypeCode: 'GOODS_ISSUE', documentNo: goodsIssueLine.goods_issue.goods_issue_no, receivedQty: 8, openDifferenceQty: 2, statusCode: 'DIFFERENCE',
        differenceReasonName: expect.any(String), shopfloorReceiptId: Number(receipt.shopfloor_receipt_id), shopfloorReceiptVersionNo: receipt.version_no,
        versionNo: goodsIssueLine.goods_issue.version_no, carryUnitName: null, carryUnitCount: null, approvalPending: false,
      });
      expect(x.find((d) => d.directionCode === 'RETURN')).toMatchObject({ documentTypeCode: 'STOCK_TRANSFER', receivedQty: 3, statusCode: 'RECEIVED', shopfloorReceiptId: null, openDifferenceQty: 0 });

      const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } });
      const days = await weeklyWorkingDays(prisma, fx.ids.p1, localDate(new Date(), plant.timezone_code));
      const y: Doc[] = (await detail('Y')).documents;
      expect(y.map((d) => [d.sentQty, d.statusCode, d.lateDays])).toEqual(expect.arrayContaining([[4, 'LATE', lateWorkingDays(DAY, today, days)], [3, 'RECEIVED', 0]]));
      expect(lateWorkingDays(DAY, today, days)).toBeGreaterThan(0);
      // 분실 결재를 기다리는 W — 남은 5 는 받기 전이라 이동 중이다. 수령을 취소해 수령 id 가 없다.
      expect((await detail('W')).documents).toEqual([expect.objectContaining({ statusCode: 'IN_TRANSIT', approvalPending: true, receivedQty: null, shopfloorReceiptId: null })]);
      expect((await detail('V')).documents.map((d: Doc) => [d.sentQty, d.receivedQty, d.statusCode])).toEqual([[5, 5, 'RECEIVED'], [2, null, 'RECEIVED'], [2, null, 'DIFFERENCE']]);
    });

    it('없는 품목 404 · 기간 400 · 권한 403', async () => {
      await request(app.getHttpServer()).get(`${BASE}/999999999`).query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today })
        .set('Cookie', fx.replenishmentCookie).expect(404);
      expect((await detail('X', { dateFrom: today, dateTo: DAY }, 400)).errors[0]).toMatchObject({ code: 'RANGE' });
      await request(app.getHttpServer()).get(`${BASE}/${Number(fx.items.X)}`).query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today })
        .set('Cookie', fx.cookie).expect(403);
    });
  });
});
