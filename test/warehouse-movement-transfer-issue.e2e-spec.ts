/**
 * 창고 간 수불 — 자재 창고가 생산 창고로 보낸 «재고 이동»(client#2891 · 사용자 결정 2026-12-26). 보충 출고와 같은 구분(ISSUE)으로 센다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `WMT${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';
const BASE = '/api/logistics/warehouse-movements';
const DOCS = '/api/logistics/warehouse-movement-documents';

interface Sent { id: number; lineId: number; versionNo: number }
interface Row { itemCode: string; directionCode: string; sentQty: number; receivedQty: number | null; inTransitQty: number; differenceQty: number; statusCode: string }

describe('창고 간 수불 — 자재 → 생산 재고 이동 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let workerId: bigint;
  let today: string;
  let pdaToken: string;
  const w: Record<string, Place> = {};
  const http = () => request(app.getHttpServer());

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
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    w.MAT2 = await fx.warehouse(fx.ids.p1, 'MAT2', 'MATERIAL');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD', 'PRODUCTION');
    w.PROD2 = await fx.warehouse(fx.ids.p1, 'PROD2', 'PRODUCTION');
    w.FAR = await fx.warehouse(fx.ids.p2, 'FAR', 'MATERIAL');
    workerId = (await prisma.worker.create({
      data: { worker_no: `${PREFIX}-WK`, worker_name: '창고', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    })).worker_id;
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'M-01-10' } });
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-PDA`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: w.MAT.warehouseId },
    });
    pdaToken = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
    today = localDate(new Date(), (await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } })).timezone_code);
    await story();
  }, 120_000);

  afterAll(async () => {
    await prisma.document_cancellation.deleteMany({ where: { cancelled_worker_id: workerId } });
    const transfer = { stock_transfer: { warehouse_stock_transfer_from_warehouse_idTowarehouse: { warehouse_code: { startsWith: PREFIX } } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  async function send(from: string, to: string, item: ItemKey, qty: number, businessDate = DAY): Promise<Sent> {
    const lotId = await fx.stock(w[from], item, qty);
    const { body } = await http().post('/api/logistics/stock-transfers').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(w[from].warehouseId), toWarehouseId: Number(w[to].warehouseId), businessDate, occurredAt: new Date().toISOString(),
        lines: [{ itemId: Number(fx.items[item]), lotId: Number(lotId), requestedQty: qty, uomId: Number(fx.ids.uom), fromLocationId: Number(w[from].locationId), toLocationId: Number(w[to].locationId) }],
      })
      .expect(201);
    return { id: body.stockTransfer.stockTransferId, lineId: body.lines[0].stockTransferLineId, versionNo: body.stockTransfer.versionNo };
  }
  const arrive = (sent: Sent, receivedQty: number) =>
    http().post(`/api/logistics/stock-transfers/${sent.id}:arrive`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: [{ stockTransferLineId: sent.lineId, receivedQty }] })
      .expect(200);

  /** 다른 공장(P2)의 자재 창고가 P1 생산 창고로 보낸 이동 — 입고 마감 같은 공장간 준비를 건너뛰려고 원장과 전표를 바로 적는다. */
  async function sendFromOtherPlant(item: ItemKey, qty: number): Promise<void> {
    const lotId = await fx.stock(w.FAR, item, qty);
    const no = `${PREFIX}-FAR`;
    await prisma.$transaction(async (tx) => {
      const header = await tx.stock_transfer.create({
        data: {
          stock_transfer_no: no, transfer_type_code: 'NORMAL', from_business_unit_id: fx.ids.unit, to_business_unit_id: fx.ids.unit,
          from_warehouse_id: w.FAR.warehouseId, to_warehouse_id: w.PROD.warehouseId, requested_at: new Date(), shipped_at: new Date(), status_code: 'REGISTERED',
        },
      });
      const at = (place: Place, inventoryStatusCode: string) => ({
        warehouseId: Number(place.warehouseId), locationId: Number(place.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode,
      });
      const posted = await app.get(InventoryPostingService).post(tx, {
        businessDate: DAY, occurredAt: new Date(), transactionTypeCode: 'STOCK_TRANSFER', transactionNo: no, statusCode: 'POSTED', plantId: Number(fx.ids.p2),
        sourceDocumentTypeCode: 'STOCK_TRANSFER', sourceDocumentId: Number(header.stock_transfer_id), idempotencyKey: no, createdBy: Number(fx.ids.user), erpMove: false,
        lines: [{ itemId: Number(fx.items[item]), lotId: Number(lotId), qty, uomId: Number(fx.ids.uom), ownershipTypeCode: 'OWNED', from: at(w.FAR, 'AVAILABLE'), to: at(w.PROD, 'IN_TRANSIT') }],
      });
      const ledger = await tx.inventory_transaction_line.findFirstOrThrow({ where: { inventory_transaction_id: posted.inventoryTransactionId } });
      await tx.stock_transfer_line.create({
        data: {
          stock_transfer_id: header.stock_transfer_id, line_no: 1, item_id: fx.items[item], lot_id: lotId, requested_qty: qty, shipped_qty: qty, uom_id: fx.ids.uom,
          from_location_id: w.FAR.locationId, to_location_id: w.PROD.locationId, issue_transaction_line_id: ledger.inventory_transaction_line_id,
        },
      });
    });
  }

  /**
   * X 100 보내 90 받음 · 오늘 5 보냄. Y 4 안 받음. Z 6 보내 0 받음 · 반납 3 보내 0 받음. W 7 보냈다 취소 · 자재 창고 2 → 생산 창고 2 로 8 보내 다 받음.
   * V 다른 공장 자재 창고가 9 보냄.
   */
  async function story(): Promise<void> {
    await arrive(await send('MAT', 'PROD', 'X', 100), 90);
    await send('MAT', 'PROD', 'X', 5, today);
    await send('MAT', 'PROD', 'Y', 4);
    await arrive(await send('MAT', 'PROD', 'Z', 6), 0);
    await arrive(await send('PROD', 'MAT', 'Z', 3), 0);
    const mistaken = await send('MAT', 'PROD', 'W', 7);
    await http().post(`/api/logistics/stock-transfers/${mistaken.id}:cancel`)
      .set('Authorization', `Bearer ${pdaToken}`).set('X-Worker-No', `${PREFIX}-WK`).set('Idempotency-Key', randomUUID())
      .send({ versionNo: mistaken.versionNo, cancelReason: `${PREFIX} 잘못 보냄` }).expect(200);
    await arrive(await send('MAT2', 'PROD2', 'W', 8), 8);
    await sendFromOtherPlant('V', 9);
  }

  const read = async (path: string, query: Record<string, unknown> = {}) =>
    (await http().get(path).query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today, size: 100, ...query }).set('Cookie', fx.replenishmentCookie).expect(200)).body;
  const detail = async (item: ItemKey) =>
    (await http().get(`${BASE}/${Number(fx.items[item])}`).query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: today }).set('Cookie', fx.replenishmentCookie).expect(200)).body;
  const code = async (item: ItemKey) => (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items[item] } })).item_code;
  const shape = (row: Row) => [row.itemCode, row.directionCode, row.sentQty, row.receivedQty, row.inTransitQty, row.differenceQty, row.statusCode];

  it('⭐ 품목 목록 — 출고 · 수령 · 이동 중 · 차이에 들어가고 결과별 품목 수를 센다', async () => {
    const body = await read(BASE);
    const row = async (item: ItemKey, issuedQty: number, receivedQty: number, issueInTransitQty: number, differenceQty: number, returnedQty: number, resultCode: string) =>
      expect.objectContaining({ itemCode: await code(item), issuedQty, receivedQty, issueInTransitQty, differenceQty, returnedQty, returnReceivedQty: 0, resultCode });
    expect(body.items).toHaveLength(5);
    expect(body.items).toEqual(expect.arrayContaining([
      await row('X', 105, 90, 5, 10, 0, 'QTY_DIFFERENCE'),
      await row('Y', 4, 0, 4, 0, 0, 'RECEIPT_LATE'),
      await row('Z', 6, 0, 0, 9, 3, 'QTY_DIFFERENCE'),
      await row('W', 8, 8, 0, 0, 0, 'MATCHED'),
      await row('V', 9, 0, 9, 0, 0, 'RECEIPT_LATE'),
    ]));
    expect(body.resultCounts).toEqual({ QTY_DIFFERENCE: 2, RECEIPT_LATE: 2, RETURN_LATE: 0, IN_TRANSIT: 0, MATCHED: 1 });
  });

  it('⭐ 전표별 목록 — 취소한 이동은 빠지고, 0 으로 도착한 줄은 출고 · 반납 모두 차이다', async () => {
    const body = await read(DOCS);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/warehouse-movement-documents');
    expect(validate(body)).toBe(true);
    expect(body.items.map(shape)).toHaveLength(7);
    expect(body.items.map(shape)).toEqual(expect.arrayContaining([
      [await code('X'), 'ISSUE', 100, 90, 0, 10, 'DIFFERENCE'],
      [await code('X'), 'ISSUE', 5, null, 5, 0, 'IN_TRANSIT'],
      [await code('Y'), 'ISSUE', 4, null, 4, 0, 'LATE'],
      [await code('Z'), 'ISSUE', 6, 0, 0, 6, 'DIFFERENCE'],
      [await code('Z'), 'RETURN', 3, 0, 0, 3, 'DIFFERENCE'],
      [await code('W'), 'ISSUE', 8, 8, 0, 0, 'RECEIVED'],
      [await code('V'), 'ISSUE', 9, null, 9, 0, 'LATE'],
    ]));
    expect(body.statusCounts).toEqual({ DIFFERENCE: 3, LATE: 2, IN_TRANSIT: 1, RECEIVED: 1 });
  });

  it('자재 창고 · 생산 창고 · 구분으로 거른다', async () => {
    const items = async (query: Record<string, unknown>) => (await read(DOCS, query)).items.map((row: Row) => [row.itemCode, row.directionCode, row.sentQty]);
    expect(await items({ materialWarehouseId: Number(w.MAT2.warehouseId) })).toEqual([[await code('W'), 'ISSUE', 8]]);
    expect(await items({ productionWarehouseId: Number(w.PROD2.warehouseId) })).toEqual([[await code('W'), 'ISSUE', 8]]);
    expect(await items({ directionCode: 'RETURN' })).toEqual([[await code('Z'), 'RETURN', 3]]);
  });

  it('⭐ 다른 공장에서 보낸 이동은 받는 생산 창고의 공장에서만 보인다', async () => {
    expect((await read(DOCS, { itemId: Number(fx.items.V) })).items).toHaveLength(1);
    expect((await read(DOCS, { plantId: Number(fx.ids.p2) })).items).toEqual([]);
  });

  it('⭐ 품목 상세 — 도착한 양은 기타가 아니라 수령이고, 전표 줄에는 생산창고 입고가 없다', async () => {
    const body = await detail('X');
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/warehouse-movements/{itemId}');
    expect(validate(body)).toBe(true);
    // 이동 중 15 = 덜 받은 10 + 오늘 보낸 5.
    expect(body.stock).toEqual({
      openingQty: 0, receivedQty: 90, productionIssuedQty: 0, returnedQty: 0, otherQty: 0, calculatedQty: 90, systemQty: 90, differenceQty: 0, inTransitQty: 15,
    });
    expect(body.documents[0]).toMatchObject({
      documentTypeCode: 'STOCK_TRANSFER', directionCode: 'ISSUE', sentQty: 100, receivedQty: 90, openDifferenceQty: 10, statusCode: 'DIFFERENCE',
      shopfloorReceiptId: null, shopfloorReceiptVersionNo: null, shopfloorReceipts: [],
    });
  });
});
