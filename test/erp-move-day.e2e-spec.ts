/**
 * ERP 이동 하루 합산(A8a · 사용자 결정 2026-12-21) — 이동 중으로 보낸 자재 ↔ 생산 이동은 출고 · 반출 때 재고이동 송신을 넣지 않고
 * 받은 거래가 받은 양을 보낸다. 그 송신을 넣기 전 버전에서 받은 줄은 닫힌 날마다 공장 · 수령 업무일 · 보낸 창고 · 받은 창고로 한 장에
 * 묶는다 — 여기 시험의 수령 · 도착은 따로 적지 않으면 그 전 버전에서 받은 것이다(`receivedBefore`).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { IF_MAT_MOVE, IF_OTHER_ISSUE, OutboxService } from '../src/core/outbox';
import { ErpSendRunner } from '../src/integration/erp/erp-send.runner';
import { MoveDayCloser } from '../src/integration/erp/move-day/move-day-close';
import { OutboundBuilder, OutboundMessage } from '../src/integration/erp/outbound-builder';
import { OutboundRows, RowDraft } from '../src/integration/erp/outbound-rows';
import { RCV_TABLES } from '../src/integration/erp/rcv-tables';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { enqueueShortageSend } from '../src/integration/erp/send/tracking-shortage.send';
import { SyncLease } from '../src/integration/erp/sync-lease';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `EMD${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';
const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ERP 이동 하루 합산 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  let cancelRouteId: bigint;
  const workOrders: bigint[] = [];
  const transmissions: bigint[] = [];
  const closer = () => new MoveDayCloser(prisma, app.get(OutboxService));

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
    fx.ids.p2 = await fx.plant('P2');
    w.FAR = await fx.warehouse(fx.ids.p2, 'FAR', 'MATERIAL');
    await fx.department('D', [w.PROD.warehouseId]);
    await prisma.worker.create({ data: { worker_no: `${PREFIX}-WK`, worker_name: '현장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({
      data: ['W-01-13', 'W-CO-09', 'M-01-05', 'W-01-07', 'M-01-10', 'W-06-12', 'W-06-10'].map((permission_code) => ({ role_id: base.role_id, permission_code })),
    });
    cancelRouteId = await seedRoute(prisma, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(w.MAT, item, 100);
    await fx.stock(w.PROD, 'Y', 30);
    await fx.stock(w.GEN, 'Z', 30);
  });

  afterAll(async () => {
    const days = await prisma.erp_move_day.findMany({ where: { plant_id: { in: [fx.ids.p1, fx.ids.p2] } }, select: { erp_move_day_id: true } });
    const ids = days.map((day) => day.erp_move_day_id);
    const moveDayMessages = { target_type_code: 'MOVE_DAY', target_id: { in: ids } };
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message: moveDayMessages, cancels_row_id: { not: null } } });
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message: moveDayMessages } });
    await prisma.integration_message.deleteMany({ where: moveDayMessages });
    await prisma.$executeRaw`DELETE FROM integration.sync_lease WHERE lease_name IN (${`${PREFIX}-LEASE`}, ${`${PREFIX}-LEASE2`})`;
    await prisma.integration_message.deleteMany({ where: { interface_code: IF_OTHER_ISSUE, target_type_code: 'WORK_ORDER', target_id: { in: workOrders } } });
    await prisma.integration_message.deleteMany({ where: { interface_code: IF_OTHER_ISSUE, target_type_code: 'TRACKING_SHORTAGE', target_id: { in: transmissions } } });
    await prisma.tracking_transmission_shortage.deleteMany({ where: { tracking_transmission_id: { in: transmissions } } });
    await prisma.tracking_transmission.deleteMany({ where: { tracking_transmission_id: { in: transmissions } } });
    // 같은 라인의 W/O 둘을 풀면 이관 계획이 생긴다 — 출고 요청보다 먼저 지운다.
    await prisma.work_order_transfer_plan.deleteMany({ where: { material_issue_request: { work_order_id: { in: workOrders } } } });
    await prisma.erp_move_day_line.deleteMany({ where: { erp_move_day_id: { in: ids } } });
    await prisma.erp_move_day.deleteMany({ where: { erp_move_day_id: { in: ids } } });
    await prisma.shift.deleteMany({ where: { plant_id: fx.ids.p1 } });
    const cancelType = { approval_type_code: 'GOODS_ISSUE_CANCEL', requested_by: fx.ids.user };
    await prisma.document_cancellation.deleteMany({ where: { cancelled_by: fx.ids.user } });
    await prisma.approval_step.deleteMany({ where: { approval_request: cancelType } });
    await prisma.approval_request.deleteMany({ where: cancelType });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.worker.deleteMany({ where: { worker_no: `${PREFIX}-WK` } });
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1 } });
    const transfer = { stock_transfer: { stock_transfer_no: { not: '' }, from_warehouse_id: { in: [w.PROD.warehouseId, w.GEN.warehouseId, w.FAR.warehouseId] } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  /** 옛 스위치를 꺼 둔 행 — 서버가 더는 읽지 않는다(늘 켜짐 · 사용자 결정 2026-12-21). */
  const oldSwitchOff = async () => {
    await prisma.operation_policy.deleteMany({ where: { plant_id: fx.ids.p1, policy_code: 'REPLENISHMENT_IN_TRANSIT' } });
    await prisma.operation_policy.create({
      data: { policy_code: 'REPLENISHMENT_IN_TRANSIT', plant_id: fx.ids.p1, value_boolean: false, effective_from: new Date('2026-01-01') },
    });
  };
  /** 원장 거래의 재고이동 송신이 있는가. */
  const queued = async (ledgerLineId: bigint | null) => {
    const line = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: ledgerLineId as bigint } });
    return prisma.integration_message.count({ where: { message_key: `${IF_MAT_MOVE}:${line.inventory_transaction_id}` } });
  };
  const issueLedger = async (goodsIssueId: number) =>
    (await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: goodsIssueId } })).inventory_transaction_line_id;

  /** 받은 거래의 송신을 지워, 그 송신을 넣기 전 버전에서 받은 것으로 만든다. */
  let receivedBefore = true;
  async function asReceivedBefore(ledgerLineId: bigint | null): Promise<void> {
    if (!receivedBefore || ledgerLineId === null) return;
    const line = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: ledgerLineId } });
    await prisma.integration_message.deleteMany({ where: { message_key: `${IF_MAT_MOVE}:${line.inventory_transaction_id}` } });
  }

  async function ship(item: ItemKey, qty: number): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, w.MAT.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: w.MAT.warehouseId }] }).expect(201);
    const id = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return (await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number;
  }
  async function receive(goodsIssueId: number, got: number, businessDate = DAY): Promise<number> {
    const [issued] = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId } });
    const res = await request(app.getHttpServer())
      .post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        businessDate, receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: [{
          goodsIssueLineId: Number(issued.goods_issue_line_id), itemId: Number(issued.item_id), lotId: Number(issued.lot_id), uomId: Number(issued.uom_id),
          issuedQty: issued.issue_qty.toNumber(), receivedQty: got, ...(got === issued.issue_qty.toNumber() ? {} : { varianceReasonCode: 'DAMAGED_IN_TRANSIT' }),
        }],
      })
      .expect(201);
    const id = res.body.shopfloorReceipt.shopfloorReceiptId as number;
    await asReceivedBefore(await receiptLedger(id));
    return id;
  }
  const receiptLedger = async (shopfloorReceiptId: number) =>
    (await prisma.shopfloor_receipt_line.findFirstOrThrow({ where: { shopfloor_receipt_id: shopfloorReceiptId } })).inventory_transaction_line_id as bigint;
  async function cancelReceipt(shopfloorReceiptId: number): Promise<void> {
    const receipt = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: shopfloorReceiptId } });
    await request(app.getHttpServer())
      .post(`/api/logistics/shopfloor-receipts/${shopfloorReceiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: receipt.version_no, cancelReason: '잘못 받음' })
      .expect(200);
  }
  /** 되돌림 원장 줄 — 원 줄과 같은 줄 번호. */
  async function reversalOf(lineId: bigint): Promise<bigint> {
    const original = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: lineId } });
    const reversal = await prisma.inventory_transaction.findFirstOrThrow({ where: { reversal_of_transaction_id: original.inventory_transaction_id } });
    return (await prisma.inventory_transaction_line.findFirstOrThrow({
      where: { inventory_transaction_id: reversal.inventory_transaction_id, line_no: original.line_no },
    })).inventory_transaction_line_id;
  }
  const issueVersion = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).version_no;
  async function cancelIssue(goodsIssueId: number): Promise<void> {
    const requested = await request(app.getHttpServer())
      .post(`/api/logistics/document-progress/GOODS_ISSUE/${goodsIssueId}:request-cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(await issueVersion(goodsIssueId)))
      .send({ reason: '잘못 보냄' })
      .expect(202);
    const approvalRequestId = requested.body.approvalRequestId as number;
    const detail = await request(app.getHttpServer()).get(`/api/app/approval-requests/${approvalRequestId}`).set('Cookie', fx.cookie).expect(200);
    await request(app.getHttpServer()).post(`/api/app/approval-requests/${approvalRequestId}:approve`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string).send({}).expect(200);
    await request(app.getHttpServer()).post(`/api/logistics/document-progress/GOODS_ISSUE/${goodsIssueId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(await issueVersion(goodsIssueId)))
      .expect(200);
  }
  async function transfer(from: Place, to: Place, item: ItemKey, qty: number, lotId?: bigint): Promise<{ id: number; lineId: number }> {
    const balance = await prisma.inventory_balance.findFirstOrThrow({
      where: { warehouse_id: from.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE', on_hand_qty: { gte: qty }, ...(lotId === undefined ? {} : { lot_id: lotId }) },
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
  async function arrive(id: number, lineId: number, receivedQty: number): Promise<void> {
    await request(app.getHttpServer())
      .post(`/api/logistics/stock-transfers/${id}:arrive`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: [{ stockTransferLineId: lineId, receivedQty }] })
      .expect(200);
    await asReceivedBefore((await transferLine(lineId)).receipt_transaction_line_id);
  }
  const transferLine = (lineId: number) => prisma.stock_transfer_line.findUniqueOrThrow({ where: { stock_transfer_line_id: lineId } });

  /** 공장의 하루 합산 장 — 날짜 · 방향 · 회차와 묶인 원장 줄. */
  async function days() {
    const rows = await prisma.erp_move_day.findMany({
      where: { plant_id: fx.ids.p1 }, include: { erp_move_day_line: true }, orderBy: [{ from_warehouse_id: 'asc' }, { round_no: 'asc' }],
    });
    return rows.map((row) => ({
      key: `${row.business_date.toISOString().slice(0, 10)} ${row.from_warehouse_id === w.MAT.warehouseId ? 'MAT→PROD' : 'PROD→MAT'} #${row.round_no}`,
      id: row.erp_move_day_id,
      lines: row.erp_move_day_line.map((line) => line.inventory_transaction_line_id).sort((a, b) => (a < b ? -1 : 1)),
    }));
  }
  const sorted = (ids: bigint[]) => [...ids].sort((a, b) => (a < b ? -1 : 1));

  describe('출고 · 반출 때 재고이동 송신', () => {
    it('⭐ 이동 중 출고와 그 취소는 넣지 않는다 — 옛 스위치를 꺼 두어도 같다(늘 켜짐)', async () => {
      const moving = await ship('X', 2);
      expect(await queued(await issueLedger(moving))).toBe(0);
      await cancelIssue(moving);
      expect(await prisma.integration_message.count({ where: { message_key: { startsWith: `${IF_MAT_MOVE}:` }, target_id: { in: await reversalIds(moving) } } })).toBe(0);

      await oldSwitchOff();
      const still = await ship('X', 1);
      expect(await queued(await issueLedger(still))).toBe(0);
    });

    it('⭐ 자재 ↔ 생산 반출은 넣지 않고 일반 재고 이동은 넣는다 — 옛 스위치를 꺼 두어도 같다(늘 켜짐)', async () => {
      const back = await transfer(w.PROD, w.MAT, 'Y', 2);
      expect(await queued((await transferLine(back.lineId)).issue_transaction_line_id)).toBe(0);
      const general = await transfer(w.GEN, w.PROD, 'Z', 2);
      expect(await queued((await transferLine(general.lineId)).issue_transaction_line_id)).toBe(1);
      expect((await prisma.stock_transfer.findMany({ where: { stock_transfer_id: { in: [back.id, general.id] } }, orderBy: { stock_transfer_id: 'asc' } }))
        .map((row) => row.erp_move_daily)).toEqual([true, false]);

      await oldSwitchOff();
      const still = await transfer(w.PROD, w.MAT, 'Y', 1);
      expect(await queued((await transferLine(still.lineId)).issue_transaction_line_id)).toBe(0);
    });
  });

  describe('받은 거래의 재고이동 송신', () => {
    beforeAll(() => { receivedBefore = false; });
    afterAll(() => { receivedBefore = true; });
    const messageOf = async (ledgerLineId: bigint | null) => {
      const line = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: ledgerLineId as bigint } });
      return prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${IF_MAT_MOVE}:${line.inventory_transaction_id}` } });
    };
    const rowsFor = async (ledgerLineId: bigint | null) => {
      const message = await messageOf(ledgerLineId);
      const drafts = await matMoveBuilder(prisma).build({
        id: message.integration_message_id, interfaceCode: message.interface_code, targetTypeCode: message.target_type_code, targetId: message.target_id,
        payload: message.payload as OutboundMessage['payload'],
      });
      return { message, drafts };
    };
    const codeOf = async (place: Place) => (await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } })).warehouse_code;
    const shown = (drafts: RowDraft[]) => drafts.map(({ values, cancels }) =>
      [cancels === undefined ? 'A' : 'C', values.PLANT_CD, values.FROM_SL_CD, values.TO_PLANT_CD, values.TO_SL_CD, values.ERP_MOV_TYPE, values.MOVE_QTY]);
    const plantCodeOf = async (plantId: bigint) => (await prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId } })).plant_code;

    it('⭐ 이동 중 출고는 받은 양이 보낸 창고 → 받은 창고 T02 로 나가고, 보낸 뒤 수령을 취소하면 그 행을 취소한다 — 하루 합산에는 다시 들지 않는다', async () => {
      const receipt = await receive(await ship('X', 5), 3);
      const received = await receiptLedger(receipt);
      const p1 = await plantCodeOf(fx.ids.p1);
      const row = [p1, await codeOf(w.MAT), p1, await codeOf(w.PROD), 'T02', '3'];
      const { message, drafts } = await rowsFor(received);
      expect(shown(drafts)).toEqual([['A', ...row]]);
      await new OutboundRows(prisma).reserve(message.integration_message_id, drafts, () => 0);
      await prisma.integration_message.update({ where: { integration_message_id: message.integration_message_id }, data: { status_code: 'PROCESSING', sent_at: new Date() } });
      await cancelReceipt(receipt);
      expect(shown((await rowsFor(await reversalOf(received))).drafts)).toEqual([['C', ...row]]);
      expect(await closer().close(new Date(Date.now() + DAY_MS))).toBe(0);
    });

    it('⭐ 재고 이동은 받은 양만 보내는 이동의 도착만 넣는다 — 반출 때 보낸 이동은 도착해도 넣지 않는다', async () => {
      const back = await transfer(w.PROD, w.MAT, 'Y', 2);
      await arrive(back.id, back.lineId, 1);
      const p1 = await plantCodeOf(fx.ids.p1);
      expect(shown((await rowsFor((await transferLine(back.lineId)).receipt_transaction_line_id)).drafts))
        .toEqual([['A', p1, await codeOf(w.PROD), p1, await codeOf(w.MAT), 'T01', '1']]);
      const across = await transfer(w.GEN, w.FAR, 'Z', 2, await fx.stock(w.GEN, 'Z', 2, '2026-09-01T00:00:00Z'));
      await arrive(across.id, across.lineId, 2);
      expect(shown((await rowsFor((await transferLine(across.lineId)).receipt_transaction_line_id)).drafts))
        .toEqual([['A', p1, await codeOf(w.GEN), await plantCodeOf(fx.ids.p2), await codeOf(w.FAR), 'T21', '2']]);
      const general = await transfer(w.GEN, w.PROD, 'Z', 1);
      await arrive(general.id, general.lineId, 1);
      expect(await queued((await transferLine(general.lineId)).receipt_transaction_line_id)).toBe(0);
    });
  });

  async function reversalIds(goodsIssueId: number): Promise<bigint[]> {
    const line = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: (await issueLedger(goodsIssueId)) as bigint } });
    return (await prisma.inventory_transaction.findMany({ where: { reversal_of_transaction_id: line.inventory_transaction_id } }))
      .map((row) => row.inventory_transaction_id);
  }

  describe('닫힌 날 묶기', () => {
    const found: Record<string, bigint> = {};
    let cutAt: Date;
    let today: string;

    it('⭐ 마감까지 받은 줄만 열쇠마다 한 장으로 묶고 송신에 넣는다 — 반출 때 보낸 이동 · 마감 뒤 수령은 빼고, 같은 마감엔 다시 안 묶는다', async () => {
      const early = await ship('X', 10);
      found.early = await receiptLedger(await receive(early, 4));
      const back = await transfer(w.PROD, w.MAT, 'Y', 3);
      await arrive(back.id, back.lineId, 3);
      found.back = (await transferLine(back.lineId)).receipt_transaction_line_id as bigint;
      // 반출 때 이미 보낸 이동(늘 켜짐 전 반출 — 하루 합산 표시가 없다)은 도착해도 묶지 않는다.
      const sent = await transfer(w.PROD, w.MAT, 'Y', 1);
      await prisma.stock_transfer.update({ where: { stock_transfer_id: sent.id }, data: { erp_move_daily: false } });
      await arrive(sent.id, sent.lineId, 1);
      const general = await transfer(w.GEN, w.PROD, 'Z', 1);
      await arrive(general.id, general.lineId, 1);
      // 반출 때 송신 메시지가 없어도 하루 합산으로 보낸 이동이 아니면 묶지 않는다(송신 기능 전에 반출한 이동).
      const old = await transfer(w.PROD, w.MAT, 'Y', 1);
      await prisma.stock_transfer.update({ where: { stock_transfer_id: old.id }, data: { erp_move_daily: false } });
      await arrive(old.id, old.lineId, 1);
      // 마감 날짜(공장 현지 오늘)에 받은 줄은 그날이 닫히는 다음 마감까지 기다린다.
      const plantTz = (await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } })).timezone_code;
      today = localDate(new Date(), plantTz);
      found.today = await receiptLedger(await receive(await ship('X', 1), 1, today));

      // 마감 = 지금(공장 현지 시각의 초) — 자정을 넘는 교대가 그때 끝난다.
      await sleep(1100);
      cutAt = new Date(Math.ceil(Date.now() / 1000) * 1000);
      const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } });
      const clock = new Intl.DateTimeFormat('en-GB', { timeZone: plant.timezone_code, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(cutAt);
      await prisma.shift.create({
        data: { plant_id: fx.ids.p1, shift_code: `${PREFIX}N`, shift_name: '야간', start_time: new Date('1970-01-01T22:00:00.000Z'), end_time: new Date(`1970-01-01T${clock}.000Z`), crosses_midnight: true },
      });
      await sleep(Math.max(0, cutAt.getTime() - Date.now()) + 1100);
      const late = await ship('Z', 5);
      found.late = await receiptLedger(await receive(late, 5));

      const first = closer();
      expect(await first.close(new Date())).toBe(2);
      const made = await days();
      expect(Object.fromEntries(made.map(({ key, lines }) => [key, lines]))).toEqual({
        [`${DAY} MAT→PROD #1`]: [found.early],
        [`${DAY} PROD→MAT #1`]: [found.back],
      });
      for (const day of made) {
        expect(await prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${IF_MAT_MOVE}:MOVE_DAY:${day.id}` } }))
          .toMatchObject({ interface_code: IF_MAT_MOVE, target_type_code: 'MOVE_DAY', target_id: day.id, status_code: 'PENDING' });
      }
      expect(await first.close(new Date())).toBe(0);
      // 다시 떠도(새 실행기) 같은 마감에는 새로 묶을 것이 없다 — 마감 뒤 수령은 다음 마감까지 기다린다.
      expect(await closer().close(new Date())).toBe(0);
    });

    it('⭐ 다음 마감엔 늦은 수령 · 묶은 수령의 취소 · 묶기 전에 받고 취소한 수령을 그 날짜의 다음 회차로 묶는다', async () => {
      await cancelReceipt(Number((await prisma.shopfloor_receipt_line.findFirstOrThrow({ where: { inventory_transaction_line_id: found.early } })).shopfloor_receipt_id));
      const undone = await ship('Y', 2);
      const undoneReceipt = await receive(undone, 2);
      const undoneLine = await receiptLedger(undoneReceipt);
      await cancelReceipt(undoneReceipt);

      expect(await closer().close(new Date(cutAt.getTime() + DAY_MS + 1000))).toBe(2);
      const made = Object.fromEntries((await days()).map(({ key, lines }) => [key, lines]));
      expect(made[`${DAY} MAT→PROD #2`]).toEqual(sorted([found.late, await reversalOf(found.early), undoneLine, await reversalOf(undoneLine)]));
      expect(made[`${today} MAT→PROD #1`]).toEqual([found.today]);
    });
  });

  describe('하루 합산을 ERP 재고이동 행으로(A8b)', () => {
    const moveDay = async (key: string) => {
      const day = (await days()).find((row) => row.key === key);
      if (day === undefined) throw new Error(`하루 합산 ${key} 가 없다`);
      return prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${IF_MAT_MOVE}:MOVE_DAY:${day.id}` } });
    };
    const asMessage = (row: { integration_message_id: bigint; interface_code: string; target_type_code: string; target_id: bigint; payload: unknown }): OutboundMessage => ({
      id: row.integration_message_id, interfaceCode: row.interface_code, targetTypeCode: row.target_type_code, targetId: row.target_id,
      payload: row.payload as OutboundMessage['payload'],
    });
    let lateY = 0;
    const build = async (key: string) => matMoveBuilder(prisma).build(asMessage(await moveDay(key)));
    const shown = (drafts: RowDraft[]) => drafts.map((draft) => ({
      cancels: draft.cancels === undefined ? null : draft.cancels.values.MAT_MOVE_NO,
      ...Object.fromEntries(['MAT_MOVE_NO', 'ITEM_CD', 'MOVE_QTY', 'ERP_MOV_TYPE', 'FROM_SL_CD', 'TO_SL_CD', 'MOVE_DT'].map((column) => [column, draft.values[column]])),
    }));
    const code = async (warehouse: Place) => (await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: warehouse.warehouseId } })).warehouse_code;
    const itemCode = async (item: ItemKey) => (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items[item] } })).item_code;
    /** 실행기가 보낸 것처럼 — 행을 예약하고 보낸 시각을 적는다. */
    async function markSent(key: string, drafts: RowDraft[]): Promise<void> {
      const message = await moveDay(key);
      await new OutboundRows(prisma).reserve(message.integration_message_id, drafts, () => 0);
      await prisma.integration_message.update({ where: { integration_message_id: message.integration_message_id }, data: { status_code: 'PROCESSING', sent_at: new Date() } });
    }
    /** 가짜 중계를 단 실행기 한 회차 — 재고이동 바꾸개가 잡은 하루 합산 id. 하루 합산은 일부러 실패시켜 보낸 것으로 남기지 않는다. */
    // 실행기 하나를 같이 쓴다 — 새로 만들면 앞 실행기가 쥔 리스(120초)를 못 잡아 회차가 그냥 끝난다.
    let runner: ErpSendRunner | undefined;
    let built: bigint[] = [];
    async function claimedMoveDays(): Promise<bigint[]> {
      built = [];
      runner ??= newRunner();
      await runner.tick();
      return built;
    }
    function newRunner(): ErpSendRunner {
      const spy: OutboundBuilder = {
        interfaceCode: IF_MAT_MOVE,
        build: async (message) => {
          if (message.targetTypeCode !== 'MOVE_DAY') return [];
          built.push(message.targetId);
          throw new Error('시험 — 보내지 않는다');
        },
      };
      const relay = {
        insertRows: async () => [], updateRows: async () => undefined, lastIfSeq: async () => 0,
        documentExists: async () => false, replies: async () => new Map(), close: async () => undefined,
      };
      return new ErpSendRunner(true, prisma, new SyncLease(prisma, `${PREFIX}-LEASE`), relay as never, [spy], RCV_TABLES, async () => 0);
    }

    it('⭐ 첫 회차는 품목마다 한 행 — 자재 → 생산 T02 · 생산 → 자재 T01, 이동일은 수령 업무일', async () => {
      const [mat, prod] = [await code(w.MAT), await code(w.PROD)];
      const forward = await moveDay(`${DAY} MAT→PROD #1`);
      expect(shown(await build(`${DAY} MAT→PROD #1`))).toEqual([{
        cancels: null, MAT_MOVE_NO: `MD${forward.target_id}-1`, ITEM_CD: await itemCode('X'), MOVE_QTY: '4', ERP_MOV_TYPE: 'T02',
        FROM_SL_CD: mat, TO_SL_CD: prod, MOVE_DT: `${DAY} 00:00:00`,
      }]);
      expect(shown(await build(`${DAY} PROD→MAT #1`))).toEqual([expect.objectContaining({ ITEM_CD: await itemCode('Y'), MOVE_QTY: '3', ERP_MOV_TYPE: 'T01', FROM_SL_CD: prod, TO_SL_CD: mat })]);
    });

    it('⭐ 앞 회차가 나가기 전에는 다음 회차를 잡지 않는다 — 실패로 남아도 기다린다', async () => {
      const [first, second] = [await moveDay(`${DAY} MAT→PROD #1`), await moveDay(`${DAY} MAT→PROD #2`)];
      expect(await claimedMoveDays()).toEqual(expect.arrayContaining([first.target_id]));
      expect(await claimedMoveDays()).not.toContain(second.target_id);
      expect((await prisma.integration_message.findUniqueOrThrow({ where: { integration_message_id: second.integration_message_id } })).status_code).toBe('PENDING');
      await prisma.integration_message.update({ where: { integration_message_id: first.integration_message_id }, data: { status_code: 'PENDING', last_error_message: null } });
    });

    it('⭐ 다음 회차는 바뀐 품목의 앞 행을 취소 행(C)으로 지우고 고친 하루 합계를 낸다 — 합계 0 이면 새 행이 없다', async () => {
      const first = await moveDay(`${DAY} MAT→PROD #1`);
      await markSent(`${DAY} MAT→PROD #1`, await build(`${DAY} MAT→PROD #1`));
      const second = await moveDay(`${DAY} MAT→PROD #2`);
      // X 는 받은 4 를 취소해 0 — 앞 행만 지운다. Y 는 묶기 전에 받고 취소해 0 이고 앞 행도 없다. Z 는 늦은 수령 5.
      expect(shown(await build(`${DAY} MAT→PROD #2`))).toEqual([
        expect.objectContaining({ cancels: `MD${first.target_id}-1`, ITEM_CD: await itemCode('X'), MOVE_QTY: '4' }),
        expect.objectContaining({ cancels: null, MAT_MOVE_NO: `MD${second.target_id}-1`, ITEM_CD: await itemCode('Z'), MOVE_QTY: '5', ERP_MOV_TYPE: 'T02' }),
      ]);
      expect(await claimedMoveDays()).toContain(second.target_id);
      await prisma.integration_message.update({ where: { integration_message_id: second.integration_message_id }, data: { status_code: 'PENDING', last_error_message: null } });
    });

    it('이 회차에 줄이 없는 품목은 앞 행을 그대로 둔다 — 늦은 Y 만 받으면 Y 한 행', async () => {
      await markSent(`${DAY} MAT→PROD #2`, await build(`${DAY} MAT→PROD #2`));
      lateY = await receive(await ship('Y', 2), 2);
      expect(await closer().close(new Date(Date.now() + 2 * DAY_MS))).toBeGreaterThanOrEqual(1);
      const third = await moveDay(`${DAY} MAT→PROD #3`);
      expect(shown(await build(`${DAY} MAT→PROD #3`))).toEqual([
        expect.objectContaining({ cancels: null, MAT_MOVE_NO: `MD${third.target_id}-1`, ITEM_CD: await itemCode('Y'), MOVE_QTY: '2' }),
      ]);
    });

    it('보낸 수령을 다 취소한 회차는 취소 행만 낸다', async () => {
      const third = await moveDay(`${DAY} MAT→PROD #3`);
      await markSent(`${DAY} MAT→PROD #3`, await build(`${DAY} MAT→PROD #3`));
      await cancelReceipt(lateY);
      expect(await closer().close(new Date(Date.now() + 3 * DAY_MS))).toBeGreaterThanOrEqual(1);
      expect(shown(await build(`${DAY} MAT→PROD #4`))).toEqual([
        expect.objectContaining({ cancels: `MD${third.target_id}-1`, ITEM_CD: await itemCode('Y'), MOVE_QTY: '2' }),
      ]);
    });
  });

  describe('소모 · 감소는 그 창고 · 품목의 하루 합산 이동이 나간 뒤에(A8c)', () => {
    let spied: bigint[] = [];
    let runner: ErpSendRunner | undefined;
    // 같은 일꾼 DB 를 먼저 쓴 시험의 대기 송신을 이 실행기가 집지 않게 한다 — 대상 id 가 겹치면 잡은 것으로 잘못 센다.
    beforeAll(() => prisma.integration_message.updateMany({ where: { interface_code: IF_OTHER_ISSUE, status_code: 'PENDING' }, data: { status_code: 'DONE' } }));
    /** 가짜 중계를 단 실행기 한 회차 — 기타출고 바꾸개가 잡은 메시지 대상 id(보낼 것은 없다). */
    async function claimedOtherIssues(): Promise<bigint[]> {
      spied = [];
      const spy: OutboundBuilder = { interfaceCode: IF_OTHER_ISSUE, build: async (message) => { spied.push(message.targetId); return []; } };
      const relay = {
        insertRows: async () => [], updateRows: async () => undefined, lastIfSeq: async () => 0,
        documentExists: async () => false, replies: async () => new Map(), close: async () => undefined,
      };
      runner ??= new ErpSendRunner(true, prisma, new SyncLease(prisma, `${PREFIX}-LEASE2`), relay as never, [spy], RCV_TABLES, async () => 0);
      await runner.tick();
      return spied;
    }
    /** 생산 창고에서 그 품목 1 을 피킹 출고한 W/O 와 최종 마감 소모 송신. 기다리기는 출고 전표의 출발 창고 · 품목만 읽어 전표만 세운다
     * (생산 창고 W/O 출고는 「출고 완료」로 전기한다). W/O id. */
    async function consumedWorkOrder(lineId: bigint, item: ItemKey): Promise<bigint> {
      const workOrder = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: '2026-11-20' });
      workOrders.push(workOrder);
      await fx.release(workOrder).expect(200);
      const [mir] = await fx.requests(workOrder);
      const order = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: mir.material_issue_request_id } });
      const balance = await prisma.inventory_balance.findFirstOrThrow({ where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE' } });
      await prisma.goods_issue.create({
        data: {
          goods_issue_no: `${PREFIX}-WO-${workOrder}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER', source_document_id: order.picking_order_id,
          source_warehouse_id: w.PROD.warehouseId, issued_at: new Date(), status_code: 'POSTED',
          goods_issue_line: { create: [{ line_no: 1, item_id: fx.items[item], lot_id: balance.lot_id as bigint, issue_qty: 1, uom_id: balance.uom_id, source_location_id: balance.location_id }] },
        },
      });
      await prisma.$transaction((tx) => app.get(OutboxService).enqueue(tx, {
        interfaceCode: IF_OTHER_ISSUE, messageKey: `${IF_OTHER_ISSUE}:WORK_ORDER:${workOrder}`, targetTypeCode: 'WORK_ORDER', targetId: workOrder, payload: {},
      }));
      return workOrder;
    }
    /** 그 창고에서 1 을 빼는 재고 조정 원장 — 기타출고 송신이 들어간다. 원장 id. */
    async function takeOne(place: Place, item: ItemKey): Promise<bigint> {
      const balance = await prisma.inventory_balance.findFirstOrThrow({
        where: { warehouse_id: place.warehouseId, item_id: fx.items[item], inventory_status_code: 'AVAILABLE', available_qty: { gte: 1 } },
      });
      const posted = await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
        businessDate: DAY, occurredAt: new Date(), transactionTypeCode: 'INVENTORY_ADJUSTMENT', transactionNo: `${PREFIX}-ADJ-${randomUUID().slice(0, 8)}`,
        statusCode: 'POSTED', plantId: Number(fx.ids.p1), sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: 1,
        idempotencyKey: `${PREFIX}-${randomUUID()}`, createdBy: Number(fx.ids.user),
        lines: [{
          itemId: Number(fx.items[item]), lotId: Number(balance.lot_id), qty: 1, uomId: Number(balance.uom_id), ownershipTypeCode: balance.ownership_type_code,
          from: { warehouseId: Number(place.warehouseId), locationId: Number(balance.location_id), qualityStatusCode: balance.quality_status_code, inventoryStatusCode: 'AVAILABLE' },
        }],
      }));
      return posted.inventoryTransactionId;
    }

    /** 그 창고에서 그 품목을 못 뺀 flowtrack 전송과 부족분 기타출고 송신. 기다리기는 부족 기록의 창고 · 품목만 읽는다. 전송 id. */
    async function shortageOf(place: Place, item: ItemKey): Promise<bigint> {
      const { base_uom_id: uomId } = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items[item] } });
      const transmission = await prisma.tracking_transmission.create({ data: {
        transmission_id: randomUUID(), kind_code: 'STOCK_MOVE', plant_id: fx.ids.p1, payload: {},
        tracking_transmission_shortage: { create: [{ item_id: fx.items[item], uom_id: uomId, warehouse_id: place.warehouseId, shortage_qty: 1 }] },
      } });
      transmissions.push(transmission.tracking_transmission_id);
      await prisma.$transaction((tx) => enqueueShortageSend(tx, app.get(OutboxService), {
        trackingTransmissionId: transmission.tracking_transmission_id, occurredAt: new Date(),
      }));
      return transmission.tracking_transmission_id;
    }

    it('⭐ 받은 자재의 하루 합산이 안 나갔으면 그 창고 · 품목의 감소와 W/O 소모를 잡지 않고, 나가면 잡는다', async () => {
      for (const item of ['X', 'Y', 'Z'] as const) await receive(await ship(item, 1), 1);
      const fromProduction = await takeOne(w.PROD, 'Y');
      const elsewhere = await takeOne(w.GEN, 'Z');
      // 같은 창고라도 들어올 하루 합산이 없는 품목은 기다리지 않는다.
      await fx.stock(w.PROD, 'W', 5);
      const otherItem = await takeOne(w.PROD, 'W');
      // 하루 합산 재고 이동(생산 → 자재)의 도착도 들어올 양이다.
      const back = await transfer(w.PROD, w.MAT, 'X', 1);
      await arrive(back.id, back.lineId, 1);
      const fromMaterial = await takeOne(w.MAT, 'X');

      // 생산 창고에서 피킹 출고한 W/O — 최종 마감 소모 송신을 넣는다. V 는 자재 창고로만 들어올 양이 있어 생산 창고 W/O 는 기다리지 않는다.
      const lineId = await fx.line('P1', 'L', await fx.department('D2', [w.PROD.warehouseId]));
      const workOrder = await consumedWorkOrder(lineId, 'Y');
      await fx.stock(w.PROD, 'V', 5);
      const backV = await transfer(w.PROD, w.MAT, 'V', 1);
      await arrive(backV.id, backV.lineId, 1);
      const otherWarehouse = await consumedWorkOrder(lineId, 'V');
      // flowtrack 부족분 송신도 같다 — 그 차감 창고 · 품목으로 들어올 하루 합산이 있으면 기다린다.
      const shortage = await shortageOf(w.PROD, 'Y');
      const shortageElsewhere = await shortageOf(w.PROD, 'W');

      const first = await claimedOtherIssues();
      expect(first).toEqual(expect.arrayContaining([elsewhere, otherItem, otherWarehouse, shortageElsewhere]));
      for (const waiting of [fromProduction, fromMaterial, workOrder, shortage]) expect(first).not.toContain(waiting);

      // 묶어 보낸 뒤에는 잡는다.
      await closer().close(new Date(Date.now() + 5 * DAY_MS));
      const ids = (await days()).map((day) => day.id);
      await prisma.integration_message.updateMany({ where: { target_type_code: 'MOVE_DAY', target_id: { in: ids } }, data: { status_code: 'PROCESSING', sent_at: new Date() } });
      const after = await claimedOtherIssues();
      expect(after).toEqual(expect.arrayContaining([fromProduction, fromMaterial, workOrder, shortage]));
    });

    it('⭐ 소모 뒤에 받은 자재는 기다리지 않는다 — 새벽마다 받는 공장이면 소모가 끝없이 밀린다', async () => {
      const today = localDate(new Date(), 'Asia/Ho_Chi_Minh');
      const tomorrow = localDate(new Date(Date.now() + DAY_MS), 'Asia/Ho_Chi_Minh');
      await receive(await ship('Y', 1), 1, today);
      const lineId = await fx.line('P1', 'L2', await fx.department('D3', [w.PROD.warehouseId]));
      const waiting = [await takeOne(w.PROD, 'Y'), await consumedWorkOrder(lineId, 'Y'), await shortageOf(w.PROD, 'Y')];
      // 야간조가 다음 날 새벽에 또 받는다 — 오늘 몫을 묶을 때 아직 닫히지 않은 날이다.
      await receive(await ship('Y', 1), 1, tomorrow);
      const before = await claimedOtherIssues();
      for (const id of waiting) expect(before).not.toContain(id);

      await closer().close(new Date(Date.now() + DAY_MS));
      const ids = (await days()).map((day) => day.id);
      await prisma.integration_message.updateMany({ where: { target_type_code: 'MOVE_DAY', target_id: { in: ids } }, data: { status_code: 'PROCESSING', sent_at: new Date() } });
      expect(await claimedOtherIssues()).toEqual(expect.arrayContaining(waiting));
      // 그 뒤에 쓴 것은 새벽에 받은 몫이 나갈 때까지 기다린다.
      const later = await takeOne(w.PROD, 'Y');
      expect(await claimedOtherIssues()).not.toContain(later);
    });
  });

  describe('송신 화면(A9)', () => {
    const MESSAGES = '/api/integration/messages';
    const messageOf = async (key: string) => {
      const day = (await days()).find((row) => row.key === key);
      if (day === undefined) throw new Error(`하루 합산 ${key} 가 없다`);
      return prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${IF_MAT_MOVE}:MOVE_DAY:${day.id}` } });
    };
    const get = async (key: string, path: string, status = 200, cookie = fx.cookie) =>
      request(app.getHttpServer()).get(`${MESSAGES}/${(await messageOf(key)).integration_message_id}/${path}`).set('Cookie', cookie).expect(status);
    const code = async (place: Place) => (await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } })).warehouse_code;
    const itemCode = async (item: ItemKey) => (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.items[item] } })).item_code;
    const line = async (item: ItemKey, qty: number, from: Place, to: Place) => ({
      itemCode: await itemCode(item), qty, storageLocationCode: await code(from), toStorageLocationCode: await code(to),
    });

    it('⭐ 보낼 내용 — 수불유형 · 보낸 창고 · 수령 업무일, 줄은 품목마다 받은 창고까지 · 다음 회차는 고친 합계 줄만, 취소만 있으면 취소 줄', async () => {
      const first = await get(`${DAY} MAT→PROD #1`, 'send-content');
      expect(violations('GET /integration/messages/{integrationMessageId}/send-content', first.body)).toEqual([]);
      expect(first.body).toMatchObject({
        blockedReason: null, isCancellation: false, erpOrderNo: null, movementTypeCode: 'T02', storageLocationCodes: [await code(w.MAT)],
        reportDate: DAY, lineCount: 1, lines: [await line('X', 4, w.MAT, w.PROD)],
      });
      const second = (await get(`${DAY} MAT→PROD #2`, 'send-content')).body;
      expect(second).toMatchObject({ isCancellation: false, lineCount: 1, lines: [await line('Z', 5, w.MAT, w.PROD)] });
      const cancelOnly = (await get(`${DAY} MAT→PROD #4`, 'send-content')).body;
      expect(cancelOnly).toMatchObject({ isCancellation: true, lineCount: 1, lines: [await line('Y', 2, w.MAT, w.PROD)] });
      const back = (await get(`${DAY} PROD→MAT #1`, 'send-content')).body;
      expect(back).toMatchObject({ movementTypeCode: 'T01', storageLocationCodes: [await code(w.PROD)], lines: [await line('Y', 3, w.PROD, w.MAT)] });

      // 목록 요약도 같은 값이다.
      const cancelMessage = await messageOf(`${DAY} MAT→PROD #4`);
      const listed = await request(app.getHttpServer()).get(MESSAGES)
        .query({
          statusCode: cancelMessage.status_code, interfaceCode: IF_MAT_MOVE, targetTypeCode: 'MOVE_DAY', includeSendContent: true, size: 20,
          createdFrom: new Date(Date.now() - DAY_MS).toISOString(), createdTo: new Date(Date.now() + DAY_MS).toISOString(),
        })
        .set('Cookie', fx.cookie).expect(200);
      expect(listed.body.items.find((item: { integrationMessageId: number }) => item.integrationMessageId === Number(cancelMessage.integration_message_id)))
        .toMatchObject({ sendContent: { isCancellation: true, movementTypeCode: 'T02', storageLocationCodes: [await code(w.MAT)], lineCount: 1, reportDate: DAY } });
    });

    it('⭐ 수령 전표 — 그 회차의 보충 수령 · 재고 이동 도착, 보낸 뒤 취소한 수령은 isCancellation · 업무일과 받은 일시 순', async () => {
      const first = await get(`${DAY} MAT→PROD #1`, 'move-receipts');
      expect(violations('GET /integration/messages/{integrationMessageId}/move-receipts', first.body)).toEqual([]);
      const [bound] = (await prisma.erp_move_day.findUniqueOrThrow({ where: { erp_move_day_id: (await messageOf(`${DAY} MAT→PROD #1`)).target_id }, include: { erp_move_day_line: true } })).erp_move_day_line;
      const receiptLine = await prisma.shopfloor_receipt_line.findFirstOrThrow({
        where: { inventory_transaction_line_id: bound.inventory_transaction_line_id }, include: { shopfloor_receipt: { include: { goods_issue: true } } },
      });
      const ledger = await prisma.inventory_transaction_line.findUniqueOrThrow({ where: { inventory_transaction_line_id: bound.inventory_transaction_line_id }, include: { inventory_transaction: true } });
      const receipt = receiptLine.shopfloor_receipt;
      expect(first.body.items).toEqual([{
        documentTypeCode: 'SHOPFLOOR_RECEIPT', documentId: Number(receipt.shopfloor_receipt_id), documentNo: receipt.shopfloor_receipt_no,
        sourceDocumentNo: receipt.goods_issue.goods_issue_no, businessDate: DAY, receivedAt: ledger.inventory_transaction.occurred_at.toISOString(),
        itemCode: await itemCode('X'), itemName: expect.any(String), qty: 4, uomCode: expect.any(String), isCancellation: false,
      }]);

      const second = (await get(`${DAY} MAT→PROD #2`, 'move-receipts')).body.items;
      expect(second.map((item: { itemCode: string; qty: number; isCancellation: boolean }) => [item.itemCode, item.qty, item.isCancellation])).toEqual([
        [await itemCode('X'), 4, true], [await itemCode('Z'), 5, false], [await itemCode('Y'), 2, false], [await itemCode('Y'), 2, true],
      ]);
      expect(second[0].documentNo).toBe(receipt.shopfloor_receipt_no);
      expect(second[3].documentNo).toBe(second[2].documentNo);

      const back = (await get(`${DAY} PROD→MAT #1`, 'move-receipts')).body.items;
      const transferred = await prisma.stock_transfer_line.findFirstOrThrow({
        where: { receipt_transaction_line_id: (await days()).find((row) => row.key === `${DAY} PROD→MAT #1`)?.lines[0] }, include: { stock_transfer: true },
      });
      expect(back).toEqual([expect.objectContaining({
        documentTypeCode: 'STOCK_TRANSFER', documentId: Number(transferred.stock_transfer_id), documentNo: transferred.stock_transfer.stock_transfer_no,
        sourceDocumentNo: transferred.stock_transfer.stock_transfer_no, itemCode: await itemCode('Y'), qty: 3, isCancellation: false,
      })]);
    });

    it('수령 전표는 하루 합산 메시지만 — 그 밖 400 · 없는 메시지 404 · 권한 없으면 403', async () => {
      const perLedger = await prisma.integration_message.findFirstOrThrow({ where: { interface_code: IF_MAT_MOVE, target_type_code: 'INVENTORY_TRANSACTION' } });
      await request(app.getHttpServer()).get(`${MESSAGES}/${perLedger.integration_message_id}/move-receipts`).set('Cookie', fx.cookie).expect(400);
      await request(app.getHttpServer()).get(`${MESSAGES}/${perLedger.integration_message_id}/send-content`).set('Cookie', fx.cookie).expect(400);
      await request(app.getHttpServer()).get(`${MESSAGES}/999999999999/move-receipts`).set('Cookie', fx.cookie).expect(404);
      await get(`${DAY} MAT→PROD #1`, 'move-receipts', 403, fx.replenishmentCookie);
    });

    it('실패한 하루 합산은 :retry 로 다시 대기에 둔다', async () => {
      const message = await messageOf(`${DAY} PROD→MAT #1`);
      await prisma.integration_message.update({ where: { integration_message_id: message.integration_message_id }, data: { status_code: 'FAILED', locked_by: null } });
      await request(app.getHttpServer()).post(`${MESSAGES}/${message.integration_message_id}:retry`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).expect(200);
      expect((await prisma.integration_message.findUniqueOrThrow({ where: { integration_message_id: message.integration_message_id } })).status_code).toBe('PENDING');
    });
  });

  describe('공장이 다른 재고 이동(T21)', () => {
    const plantCode = async (plantId: bigint) => (await prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId } })).plant_code;
    const code = async (place: Place) => (await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } })).warehouse_code;
    /** 받은 공장의 하루 합산 한 장을 재고이동 행으로. */
    async function rowsOf(from: Place, to: Place) {
      const day = await prisma.erp_move_day.findFirstOrThrow({ where: { from_warehouse_id: from.warehouseId, to_warehouse_id: to.warehouseId } });
      const message = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${IF_MAT_MOVE}:MOVE_DAY:${day.erp_move_day_id}` } });
      const drafts = await matMoveBuilder(prisma).build({
        id: message.integration_message_id, interfaceCode: message.interface_code, targetTypeCode: message.target_type_code, targetId: message.target_id,
        payload: message.payload as OutboundMessage['payload'],
      });
      return { plantId: day.plant_id, rows: drafts.map((draft) => draft.values) };
    }
    const tomorrow = () => new Date(Date.now() + DAY_MS + 1000);

    it('⭐ 반출 때는 보내지 않고, 도착한 LOT 만 받은 공장의 하루 합산 T21 한 행으로 나간다 — 안 온 LOT 은 빠진다', async () => {
      // 공장을 넘기는 LOT 은 통째로 보내고 통째로 받는다 — LOT 둘을 보내 하나만 받는다.
      const arrived = await fx.stock(w.GEN, 'Z', 3, '2026-09-01T00:00:00Z');
      const missing = await fx.stock(w.GEN, 'Z', 2, '2026-09-01T00:00:00Z');
      const [first, second] = [await transfer(w.GEN, w.FAR, 'Z', 3, arrived), await transfer(w.GEN, w.FAR, 'Z', 2, missing)];
      expect(await queued((await transferLine(first.lineId)).issue_transaction_line_id)).toBe(0);
      expect((await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: first.id } })).erp_move_daily).toBe(true);

      await arrive(first.id, first.lineId, 3);
      await arrive(second.id, second.lineId, 0);
      await closer().close(tomorrow());
      const made = await rowsOf(w.GEN, w.FAR);
      expect(made.plantId).toBe(fx.ids.p2);
      expect(made.rows).toEqual([expect.objectContaining({
        PLANT_CD: await plantCode(fx.ids.p1), FROM_SL_CD: await code(w.GEN), TO_PLANT_CD: await plantCode(fx.ids.p2), TO_SL_CD: await code(w.FAR),
        ERP_MOV_TYPE: 'T21', MOVE_QTY: '3', MOVE_DT: `${DAY} 00:00:00`,
      })]);
    });

    it('돌아오는 방향도 T21 — 보낸 공장과 받은 공장이 뒤바뀐다', async () => {
      const back = await transfer(w.FAR, w.GEN, 'Z', 3);
      expect(await queued((await transferLine(back.lineId)).issue_transaction_line_id)).toBe(0);
      await arrive(back.id, back.lineId, 3);
      await closer().close(tomorrow());
      const made = await rowsOf(w.FAR, w.GEN);
      expect(made.plantId).toBe(fx.ids.p1);
      expect(made.rows).toEqual([expect.objectContaining({
        PLANT_CD: await plantCode(fx.ids.p2), FROM_SL_CD: await code(w.FAR), TO_PLANT_CD: await plantCode(fx.ids.p1), TO_SL_CD: await code(w.GEN),
        ERP_MOV_TYPE: 'T21', MOVE_QTY: '3',
      })]);
    });
  });
});

function violations(operation: string, body: unknown): unknown[] {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  const validate = ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  return validate(body) ? [] : validate.errors ?? [];
}
