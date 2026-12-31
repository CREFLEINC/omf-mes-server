/**
 * 받기 전 재고 이동의 반출 취소(사용자 결정 2026-12-25) — 보낸 창고 PDA 가 잘못 보낸 이동을 결재 없이 없던 일로 한다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { IF_MAT_MOVE } from '../src/core/outbox';
import { postPutaway } from '../src/logistics/putaway/putaway-posting';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const PREFIX = `TDC${randomUUID().slice(0, 6)}`;
const DAY = '2026-11-05';
const WORKER_NO = `${PREFIX}-WK`;
const CANCEL = 'POST /logistics/stock-transfers/{stockTransferId}:cancel';

interface Sent {
  id: number;
  lineId: number;
  lotId: bigint;
  versionNo: number;
}

describe('받기 전 재고 이동 반출 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let workerId: bigint;
  let lossRouteId: bigint;
  const w: Record<string, Place> = {};
  const pda: Record<string, { token: string; terminalId: bigint }> = {};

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
    w.GEN = await fx.warehouse(fx.ids.p1, 'GEN');
    w.GEN2 = await fx.warehouse(fx.ids.p1, 'GEN2');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD', 'PRODUCTION');
    w.FAR = await fx.warehouse(fx.ids.p2, 'FAR');
    w.RW = await fx.warehouse(fx.ids.p1, 'RW', 'REWORK');
    workerId = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: '보낸 사람', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    })).worker_id;
    await prisma.worker.create({ data: { worker_no: `${WORKER_NO}2`, worker_name: '다른 공장', business_unit_id: fx.ids.unit, plant_id: fx.ids.p2, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    // 결재함(W-CO-09)은 분실 결재를 반려하는 데 쓴다.
    await prisma.role_permission.createMany({ data: ['M-01-10', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    lossRouteId = await seedRoute(prisma, 'INVENTORY_ADJUSTMENT', [fx.ids.user]);
    pda.GEN = await terminal('GEN', fx.ids.p1, w.GEN.warehouseId);
    pda.GEN2 = await terminal('GEN2', fx.ids.p1, w.GEN2.warehouseId);
    pda.MAT = await terminal('MAT', fx.ids.p1, w.MAT.warehouseId);
    pda.PROD = await terminal('PROD', fx.ids.p1, w.PROD.warehouseId);
    pda.NONE = await terminal('NONE', fx.ids.p1, null);
    pda.FAR = await terminal('FAR', fx.ids.p2, w.FAR.warehouseId);
  }, 120_000);

  afterAll(async () => {
    await prisma.document_cancellation.deleteMany({ where: { cancelled_worker_id: workerId } });
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    const loss = { approval_type_code: 'INVENTORY_ADJUSTMENT', target_type_code: 'IN_TRANSIT_RESOLUTION' };
    await prisma.approval_step.deleteMany({ where: { approval_request: loss } });
    await prisma.approval_request.deleteMany({ where: loss });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: lossRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: lossRouteId } });
    const transfer = { stock_transfer: { warehouse_stock_transfer_from_warehouse_idTowarehouse: { warehouse_code: { startsWith: PREFIX } } } };
    await prisma.stock_transfer_line.deleteMany({ where: transfer });
    await prisma.stock_transfer.deleteMany({ where: transfer.stock_transfer });
    await fx.cleanup();
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const byPda = (test: request.Test, key: string) =>
    test.set('Authorization', `Bearer ${pda[key].token}`).set('X-Worker-No', key === 'FAR' ? `${WORKER_NO}2` : WORKER_NO).set('Idempotency-Key', randomUUID());

  /** 보낸 창고 PDA 가 반출한다 — 버전은 PDA 가 실제로 받는 반출 응답의 것이다. */
  async function send(
    from: string, to: string, item: ItemKey, qty: number, shelf: Place = w[from], as: { type?: string; defective?: boolean } = {},
  ): Promise<Sent> {
    const lotId = await fx.stock(shelf, item, qty);
    if (as.defective) {
      await prisma.inventory_balance.updateMany({ where: { lot_id: lotId }, data: { quality_status_code: 'DEFECTIVE', inventory_status_code: 'ON_HOLD' } });
    }
    const res = await byPda(http().post('/api/logistics/stock-transfers'), from)
      .send({
        transferTypeCode: as.type ?? 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
        fromWarehouseId: Number(w[from].warehouseId), toWarehouseId: Number(w[to].warehouseId), businessDate: DAY, occurredAt: new Date().toISOString(),
        lines: [{ itemId: Number(fx.items[item]), lotId: Number(lotId), requestedQty: qty, uomId: Number(fx.ids.uom), fromLocationId: Number(shelf.locationId), toLocationId: Number(w[to].locationId) }],
      })
      .expect(201);
    return { id: res.body.stockTransfer.stockTransferId, lineId: res.body.lines[0].stockTransferLineId, lotId, versionNo: res.body.stockTransfer.versionNo };
  }
  const cancel = (sent: Sent, key: string, versionNo = sent.versionNo) =>
    byPda(http().post(`/api/logistics/stock-transfers/${sent.id}:cancel`), key).send({ versionNo, cancelReason: `${PREFIX} 다른 창고로 잘못 보냄` });
  const arrive = (sent: Sent, receivedQty: number, key: string) =>
    byPda(http().post(`/api/logistics/stock-transfers/${sent.id}:arrive`), key)
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), lines: [{ stockTransferLineId: sent.lineId, receivedQty }] });
  const resolve = (sent: Sent, resolutionCode: 'LOST' | 'RETURN_TO_SENDER', qty: number, versionNo: number) =>
    http().post('/api/logistics/warehouse-movements/differences:resolve')
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        documentTypeCode: 'STOCK_TRANSFER', documentLineId: sent.lineId, versionNo, resolutionCode, qty,
        reason: `${PREFIX} 처리`, businessDate: '2026-11-07', occurredAt: '2026-11-07T03:00:00.000Z',
      });
  const versionOf = async (sent: Sent) => (await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: sent.id } })).version_no;
  /** LOT 의 재고가 지금 어디에 얼마나 있는가 — `창고 재고상태 수량`. */
  async function stockOf(lotId: bigint): Promise<string[]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId, on_hand_qty: { gt: 0 } }, include: { warehouse: true } });
    return rows.map((row) => `${row.warehouse.warehouse_code.slice(PREFIX.length + 1)} ${row.inventory_status_code} ${row.on_hand_qty.toNumber()}`);
  }
  const codes = (res: { body: { errors: { code: string }[] } }) => res.body.errors.map((error) => error.code);
  async function rejectLoss(approvalRequestNo: string): Promise<void> {
    const approval = await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_no: approvalRequestNo } });
    const detail = await http().get(`/api/app/approval-requests/${approval.approval_request_id}`).set('Cookie', fx.cookie).expect(200);
    await http().post(`/api/app/approval-requests/${approval.approval_request_id}:reject`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string).send({ comment: '분실 아님' }).expect(200);
  }
  /** PDA 가 보는 재고 이동 목록 — 취소할 이동(`dispatchCancelableOnly`)이나 도착 대기(`inTransitOnly`). */
  const listed = async (key: string, only: 'dispatchCancelableOnly' | 'inTransitOnly', status = 200) =>
    ((await http().get('/api/logistics/stock-transfers').query({ [only]: 'true', size: 100 }).set('Authorization', `Bearer ${pda[key].token}`).expect(status))
      .body.items ?? []) as { stockTransferId: number; versionNo: number }[];
  const idsOf = async (key: string, only: 'dispatchCancelableOnly' | 'inTransitOnly') => (await listed(key, only)).map((row) => row.stockTransferId);

  it('⭐ 보낸 창고 PDA 가 취소하면 재고가 보낸 위치로 돌아오고 취소한 작업자 · 단말 · 사유가 남는다 — 옛 버전은 409', async () => {
    const sent = await send('GEN', 'GEN2', 'X', 5);
    expect(await stockOf(sent.lotId)).toEqual(['GEN2 IN_TRANSIT 5']);

    await cancel(sent, 'GEN', sent.versionNo + 7).expect(409);
    expect(await stockOf(sent.lotId)).toEqual(['GEN2 IN_TRANSIT 5']);

    const done = await expectOnceAfterFailure(prisma, sameKey(() => cancel(sent, 'GEN')), 200);
    expect(done.body).toMatchObject({ stockTransferId: sent.id, statusCode: 'CANCELLED', receivedAt: null, versionNo: sent.versionNo + 1 });
    const validate = contractValidator('logistics-01자재창고.json', CANCEL);
    expect(validate(done.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);

    const back = await prisma.inventory_balance.findMany({ where: { lot_id: sent.lotId, on_hand_qty: { gt: 0 } } });
    expect(back.map((row) => [row.location_id, row.inventory_status_code, row.quality_status_code, row.on_hand_qty.toNumber()]))
      .toEqual([[w.GEN.locationId, 'AVAILABLE', 'NORMAL', 5]]);
    const cancellation = await prisma.document_cancellation.findMany({ where: { document_type_code: 'STOCK_TRANSFER', document_id: BigInt(sent.id) } });
    expect(cancellation).toMatchObject([{
      previous_status_code: 'REGISTERED', reason_detail: `${PREFIX} 다른 창고로 잘못 보냄`, cancelled_worker_id: workerId, cancelled_terminal_id: pda.GEN.terminalId, cancelled_by: null,
    }]);
    const audit = await prisma.audit_event.findMany({ where: { target_type_code: 'STOCK_TRANSFER', target_id: BigInt(sent.id), event_type_code: 'CANCEL' } });
    expect(audit).toMatchObject([{ terminal_id: pda.GEN.terminalId, after_value: { workerNo: WORKER_NO, operationKey: CANCEL } }]);

    expect(codes(await cancel(sent, 'GEN', sent.versionNo + 1).expect(409))).toEqual(['ALREADY_CANCELLED']);
  });

  it('⭐ 받는 창고 PDA · 창고 없는 PDA · 다른 공장 PDA · 관리웹 계정은 취소하지 못한다', async () => {
    const sent = await send('GEN', 'GEN2', 'X', 4);

    for (const key of ['GEN2', 'NONE', 'FAR']) await cancel(sent, key).expect(401);
    const web = await http().post(`/api/logistics/stock-transfers/${sent.id}:cancel`)
      .set('Cookie', fx.cookie).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ versionNo: sent.versionNo, cancelReason: '관리웹에서' }).expect(403);
    expect(codes(web)).toEqual(['PERMISSION_DENIED']);

    expect(await stockOf(sent.lotId)).toEqual(['GEN2 IN_TRANSIT 4']);
    expect(await versionOf(sent)).toBe(sent.versionNo);
  });

  it('⭐ 받는 창고가 받은 이동은 일부만 받았어도 취소하지 못한다', async () => {
    const whole = await send('GEN', 'GEN2', 'X', 3);
    await arrive(whole, 3, 'GEN2').expect(200);
    expect(codes(await cancel(whole, 'GEN', await versionOf(whole)).expect(409))).toEqual(['STATE_LOCKED']);

    const partial = await send('GEN', 'GEN2', 'X', 6);
    await arrive(partial, 2, 'GEN2').expect(200);
    // 받는 창고가 먼저 받아 버전이 올랐어도 「다시 읽으세요」가 아니라 받았다는 까닭을 듣는다.
    expect(codes(await cancel(partial, 'GEN').expect(409))).toEqual(['STATE_LOCKED']);
    expect(await stockOf(partial.lotId)).toEqual(expect.arrayContaining(['GEN2 AVAILABLE 2', 'GEN2 IN_TRANSIT 4']));
  });

  it('⭐ 분실 · 되돌림으로 처리한 이동은 취소하지 못하고, 분실 결재가 반려되면 다시 취소할 수 있다', async () => {
    const returned = await send('GEN', 'GEN2', 'Y', 5);
    await resolve(returned, 'RETURN_TO_SENDER', 1, returned.versionNo).expect(201);
    expect(codes(await cancel(returned, 'GEN', await versionOf(returned)).expect(409))).toEqual(['STATE_LOCKED']);
    expect(await stockOf(returned.lotId)).toEqual(expect.arrayContaining(['GEN AVAILABLE 1', 'GEN2 IN_TRANSIT 4']));

    const lost = await send('GEN', 'GEN2', 'Y', 5);
    const pending = await resolve(lost, 'LOST', 2, lost.versionNo).expect(201);
    expect(codes(await cancel(lost, 'GEN', await versionOf(lost)).expect(409))).toEqual(['STATE_LOCKED']);

    await rejectLoss(pending.body.approvalRequestNo);
    await cancel(lost, 'GEN', await versionOf(lost)).expect(200);
    expect(await stockOf(lost.lotId)).toEqual(['GEN AVAILABLE 5']);
  });

  it('⭐ 취소한 이동은 받는 창고의 도착 처리와 분실 · 되돌림 처리를 받지 않는다', async () => {
    const sent = await send('GEN', 'GEN2', 'X', 5);
    await cancel(sent, 'GEN').expect(200);

    // 받는 창고 PDA 가 오프라인으로 쌓아 둔 도착이 취소 뒤에 올라온다.
    const late = await arrive(sent, 5, 'GEN2').expect(400);
    expect(late.body.errors).toMatchObject([{ field: 'stockTransferId', code: 'STATE_LOCKED' }]);
    expect(codes(await resolve(sent, 'RETURN_TO_SENDER', 1, await versionOf(sent)).expect(400))).toEqual(['STATE_LOCKED']);
    expect(await stockOf(sent.lotId)).toEqual(['GEN AVAILABLE 5']);
  });

  it('⭐ 반출 때 ERP 로 보낸 이동은 취소가 ERP 대기에 들어가고, 받을 때 보내는 자재 → 생산 이동은 아무것도 들어가지 않는다', async () => {
    const ledgers = (sent: Sent) => prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'STOCK_TRANSFER', source_document_id: BigInt(sent.id) }, orderBy: { inventory_transaction_id: 'asc' },
    });
    const queued = (ledgerId: bigint) => prisma.integration_message.count({ where: { message_key: `${IF_MAT_MOVE}:${ledgerId}` } });

    const general = await send('GEN', 'GEN2', 'Z', 3);
    await cancel(general, 'GEN').expect(200);
    const [dispatch, reversal] = await ledgers(general);
    expect(reversal.reversal_of_transaction_id).toBe(dispatch.inventory_transaction_id);
    expect(reversal.business_date.toISOString().slice(0, 10)).toBe(DAY);
    expect([await queued(dispatch.inventory_transaction_id), await queued(reversal.inventory_transaction_id)]).toEqual([1, 1]);

    const daily = await send('MAT', 'PROD', 'Z', 3);
    await cancel(daily, 'MAT').expect(200);
    const [dailyDispatch, dailyReversal] = await ledgers(daily);
    expect([await queued(dailyDispatch.inventory_transaction_id), await queued(dailyReversal.inventory_transaction_id)]).toEqual([0, 0]);
    expect(await stockOf(daily.lotId)).toEqual(['MAT AVAILABLE 3']);
  });

  it('⭐ 보낸 위치를 그사이 사용 중지했으면 취소가 그 위치를 다시 켜고 재고를 돌려놓는다', async () => {
    const shelf = await prisma.location.create({
      data: { warehouse_id: w.GEN.warehouseId, location_code: `${PREFIX}-GEN-02`, location_name: '치운 선반', location_type_code: 'DEFAULT' },
    });
    const sent = await send('GEN', 'GEN2', 'X', 2, { warehouseId: w.GEN.warehouseId, locationId: shelf.location_id });
    await prisma.location.update({ where: { location_id: shelf.location_id }, data: { is_active: false } });

    await cancel(sent, 'GEN').expect(200);
    expect((await prisma.location.findUniqueOrThrow({ where: { location_id: shelf.location_id } })).is_active).toBe(true);
    const back = await prisma.inventory_balance.findMany({ where: { lot_id: sent.lotId, on_hand_qty: { gt: 0 } } });
    expect(back.map((row) => [row.location_id, row.on_hand_qty.toNumber()])).toEqual([[shelf.location_id, 2]]);
  });

  it('⭐ 보낸 창고 PDA 는 취소할 수 있는 이동만 목록으로 받고 그 버전으로 취소한다 — 반출 때 받은 옛 버전은 409', async () => {
    const mine = await send('GEN', 'GEN2', 'X', 5);
    const received = await send('GEN', 'GEN2', 'X', 2);
    await arrive(received, 1, 'GEN2').expect(200);
    const handled = await send('GEN', 'GEN2', 'X', 2);
    await resolve(handled, 'RETURN_TO_SENDER', 1, handled.versionNo).expect(201);
    const others = await send('MAT', 'PROD', 'Z', 1);
    // 분실 결재를 올렸다 반려되면 다시 취소할 수 있지만 버전은 올라 있다.
    await rejectLoss((await resolve(mine, 'LOST', 1, mine.versionNo).expect(201)).body.approvalRequestNo);

    const ids = await idsOf('GEN', 'dispatchCancelableOnly');
    expect(ids).toContain(mine.id);
    for (const hidden of [received, handled, others]) expect(ids).not.toContain(hidden.id);
    expect(await idsOf('MAT', 'dispatchCancelableOnly')).toEqual([others.id]);
    await listed('NONE', 'dispatchCancelableOnly', 401);

    await cancel(mine, 'GEN').expect(409);
    const row = (await listed('GEN', 'dispatchCancelableOnly')).find((found) => found.stockTransferId === mine.id);
    const done = await cancel(mine, 'GEN', row?.versionNo).expect(200);
    expect(done.body).toMatchObject({ statusCode: 'CANCELLED', cancelledAt: expect.any(String), cancelledByName: '보낸 사람', cancelReason: `${PREFIX} 다른 창고로 잘못 보냄` });
    expect(await idsOf('GEN', 'dispatchCancelableOnly')).not.toContain(mine.id);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/stock-transfers');
    const all = await http().get('/api/logistics/stock-transfers').query({ fromWarehouseId: Number(w.GEN.warehouseId), size: 100 }).set('Cookie', fx.cookie).expect(200);
    expect(validate(all.body)).toBe(true);
    expect(all.body.items.some((row: object) => 'lines' in row)).toBe(false);
    // 줄을 함께 받으면 이동마다 줄 조회와 같은 값이다.
    const withLines = await http().get('/api/logistics/stock-transfers').query({ fromWarehouseId: Number(w.GEN.warehouseId), size: 100, withLines: 'true' }).set('Cookie', fx.cookie).expect(200);
    expect(validate(withLines.body)).toBe(true);
    expect(withLines.body.items.length).toBeGreaterThan(1);
    for (const { lines, ...row } of withLines.body.items as { stockTransferId: number; lines: unknown[] }[]) {
      expect(all.body.items).toContainEqual(row);
      expect(lines).toEqual((await http().get(`/api/logistics/stock-transfers/${row.stockTransferId}/lines`).set('Cookie', fx.cookie).expect(200)).body.items);
    }
    expect(all.body.items.find((found: { stockTransferId: number }) => found.stockTransferId === mine.id)).toMatchObject({ cancelledByName: '보낸 사람' });
  });

  it('⭐ 불량 반출도 받기 전이면 목록에 나오고 취소된다 — 재고는 보낼 때의 품질 · 재고 상태로 돌아오고, 받은 뒤에는 취소하지 못한다(omf-all-around#544)', async () => {
    const sent = await send('GEN', 'RW', 'X', 5, w.GEN, { type: 'DEFECT_RETURN', defective: true });
    expect(await idsOf('GEN', 'dispatchCancelableOnly')).toContain(sent.id);

    expect((await cancel(sent, 'GEN').expect(200)).body).toMatchObject({ transferTypeCode: 'DEFECT_RETURN', statusCode: 'CANCELLED' });
    const back = await prisma.inventory_balance.findMany({ where: { lot_id: sent.lotId, on_hand_qty: { gt: 0 } } });
    expect(back.map((row) => [row.location_id, row.quality_status_code, row.inventory_status_code, row.on_hand_qty.toNumber()]))
      .toEqual([[w.GEN.locationId, 'DEFECTIVE', 'ON_HOLD', 5]]);

    const received = await send('GEN', 'GEN2', 'X', 3, w.GEN, { type: 'DEFECT_RETURN' });
    await arrive(received, 3, 'GEN2').expect(200);
    expect(await idsOf('GEN', 'dispatchCancelableOnly')).not.toContain(received.id);
    expect(codes(await cancel(received, 'GEN', await versionOf(received)).expect(409))).toEqual(['STATE_LOCKED']);
  });

  it('⭐ 적치 작업의 내부 번호가 이동과 같아도 이동의 반출만 되돌리고 적치 기록은 그대로다(omf-all-around#544)', async () => {
    const sent = await send('GEN', 'GEN2', 'X', 5);
    const putLot = await fx.stock(w.GEN, 'Y', 4);
    const putawayTaskNo = `PT-${PREFIX}-1`;
    await prisma.$transaction((tx) => postPutaway(tx, app.get(InventoryPostingService), {
      businessDate: DAY, occurredAt: new Date(), plantId: Number(fx.ids.p1), putawayTaskId: sent.id, putawayTaskNo,
      itemId: Number(fx.items.Y), lotId: Number(putLot), uomId: Number(fx.ids.uom), toWarehouseId: Number(w.GEN2.warehouseId), toLocationId: Number(w.GEN2.locationId), createdBy: undefined,
      parts: [{
        qty: new Prisma.Decimal(4),
        origin: { warehouseId: Number(w.GEN.warehouseId), locationId: Number(w.GEN.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', ownershipTypeCode: 'OWNED', ownerPartnerId: null },
      }],
    }));

    await cancel(sent, 'GEN').expect(200);
    expect(await stockOf(sent.lotId)).toEqual(['GEN AVAILABLE 5']);
    expect(await stockOf(putLot)).toEqual(['GEN2 AVAILABLE 4']);
    const putaway = await prisma.inventory_transaction.findFirstOrThrow({ where: { transaction_no: putawayTaskNo } });
    expect(await prisma.inventory_transaction.count({ where: { reversal_of_transaction_id: putaway.inventory_transaction_id } })).toBe(0);
  });

  it('⭐ 취소한 이동과 남은 양을 모두 되돌린 이동은 받는 창고 PDA 의 도착 대기와 홈 건수에서 빠진다 — 일부만 되돌렸거나 분실 결재 중이면 남는다', async () => {
    const arrivals = async () => (await http().get('/api/app/terminal-work-counts').set('Authorization', `Bearer ${pda.GEN2.token}`).expect(200)).body.stockTransferArrival as number;
    const cancelled = await send('GEN', 'GEN2', 'Y', 5);
    const returnedAll = await send('GEN', 'GEN2', 'Y', 3);
    await resolve(returnedAll, 'RETURN_TO_SENDER', 3, returnedAll.versionNo).expect(201);
    const returnedPart = await send('GEN', 'GEN2', 'Y', 4);
    await resolve(returnedPart, 'RETURN_TO_SENDER', 1, returnedPart.versionNo).expect(201);
    const lossPending = await send('GEN', 'GEN2', 'Y', 2);
    await resolve(lossPending, 'LOST', 2, lossPending.versionNo).expect(201);

    const before = await idsOf('GEN2', 'inTransitOnly');
    expect(before).toEqual(expect.arrayContaining([cancelled.id, returnedPart.id, lossPending.id]));
    expect(before).not.toContain(returnedAll.id);
    expect(await arrivals()).toBe(before.length);

    await cancel(cancelled, 'GEN').expect(200);
    const after = await idsOf('GEN2', 'inTransitOnly');
    expect(after).toEqual(before.filter((id) => id !== cancelled.id));
    expect(await arrivals()).toBe(after.length);
  });

  it('⭐ 취소한 이동은 이동 중 재고 조회와 창고 간 수불에서 빠진다', async () => {
    const inTransit = async () => ((await http().get('/api/inventory/in-transit').query({ plantId: Number(fx.ids.p1), size: 200 }).set('Cookie', fx.replenishmentCookie).expect(200))
      .body.items as { documentTypeCode: string; documentId: number }[]).filter((line) => line.documentTypeCode === 'STOCK_TRANSFER').map((line) => line.documentId);
    const movementNos = async () => ((await http().get('/api/logistics/warehouse-movement-documents')
      .query({ plantId: Number(fx.ids.p1), dateFrom: DAY, dateTo: DAY, size: 100 }).set('Cookie', fx.replenishmentCookie).expect(200)).body.items as { documentNo: string }[]).map((row) => row.documentNo);
    // 창고 간 수불은 생산 창고 → 자재 창고 이동(반납)을 싣는다.
    const back = await send('PROD', 'MAT', 'Z', 2);
    const no = (await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: back.id } })).stock_transfer_no;
    expect([await inTransit(), await movementNos()]).toEqual([expect.arrayContaining([back.id]), expect.arrayContaining([no])]);

    await cancel(back, 'PROD').expect(200);
    expect(await inTransit()).not.toContain(back.id);
    expect(await movementNos()).not.toContain(no);
  });

  async function terminal(code: string, plantId: bigint, warehouseId: bigint | null): Promise<{ token: string; terminalId: bigint }> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    const token = app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) });
    return { token, terminalId: row.terminal_id };
  }
});
