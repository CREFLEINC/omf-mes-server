/**
 * PDA 가 잘못 확정한 자재 피킹 출고를 결재 없이 취소한다(사용자 결정 2026-12-25) — 자재 창고 → 생산 창고 보충 출고.
 * 같은 창고 PDA 작업자 누구나 · 시간 제한 없음. W/O 출고(투입 · 최종 마감 · 반납)는 `pda-issue-cancel-work-order.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const PREFIX = `PIC${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const CANCEL = 'POST /logistics/goods-issues/{goodsIssueId}:cancel';
const CONTRACT = 'logistics-01자재창고.json';
const REASON = '품목을 잘못 집어 확정함';
type Pda = 'own' | 'other' | 'none' | 'pop' | 'popOther' | 'popNone';

describe('PDA 자재 피킹 출고 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const tokens = {} as Record<Pda, string>;
  const terminalIds = {} as Record<Pda, bigint>;
  let workerId: bigint;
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
    workerId = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: '창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    })).worker_id;
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-13', 'W-CO-09', 'M-01-16', 'W-01-07'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    cancelRouteId = await seedRoute(prisma, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
    const jwt = app.get(JwtService);
    const places: Record<Pda, [string, bigint | null]> = {
      own: ['MOBILE', w.MAT.warehouseId], other: ['MOBILE', w.GEN.warehouseId], none: ['MOBILE', null], pop: ['POP', w.MAT.warehouseId],
      popOther: ['POP', w.GEN.warehouseId], popNone: ['POP', null],
    };
    for (const pda of Object.keys(places) as Pda[]) {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${PREFIX}-T-${pda}`, plant_id: fx.ids.p1, terminal_type_code: places[pda][0], status_code: 'RUNNING', warehouse_id: places[pda][1],
      } });
      terminalIds[pda] = terminal.terminal_id;
      tokens[pda] = jwt.sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1) });
    }
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(w.MAT, item, 100);
  });

  afterAll(async () => {
    await prisma.document_cancellation.deleteMany({ where: { OR: [{ cancelled_worker_id: workerId }, { cancelled_by: fx.ids.user }] } });
    const cancelType = { approval_type_code: 'GOODS_ISSUE_CANCEL', requested_by: fx.ids.user };
    await prisma.approval_step.deleteMany({ where: { approval_request: cancelType } });
    await prisma.approval_request.deleteMany({ where: cancelType });
    await prisma.approval_route_step.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await prisma.approval_route.deleteMany({ where: { approval_route_id: cancelRouteId } });
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  /** 보충 요청 → 피킹 → 출고 확정. 다시 피킹할 때 쓸 요청 id 도 낸다. */
  async function ship(item: ItemKey, qty: number): Promise<{ id: number; requestId: bigint }> {
    await fx.manage(w.PROD.warehouseId, item, w.MAT.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: w.MAT.warehouseId }] }).expect(201);
    const requestId = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(requestId, qty);
    return { id: (await fx.issue(requestId, qty)).body.goodsIssue.goodsIssueId as number, requestId };
  }
  const sendCancel = (goodsIssueId: number, pda: Pda, key: string) =>
    request(app.getHttpServer()).post(`/api/logistics/goods-issues/${goodsIssueId}:cancel`)
      .set('Authorization', `Bearer ${tokens[pda]}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', key)
      .send({ cancelReason: REASON });
  const cancelByPda = (goodsIssueId: number, status: number, pda: Pda = 'own', key: string = randomUUID()) =>
    sendCancel(goodsIssueId, pda, key).expect(status);
  const stockOf = async (warehouseId: bigint, item: ItemKey, status: string) =>
    (await prisma.inventory_balance.aggregate({
      where: { warehouse_id: warehouseId, item_id: fx.items[item], inventory_status_code: status }, _sum: { on_hand_qty: true },
    }))._sum.on_hand_qty?.toNumber() ?? 0;
  const statusOf = async (goodsIssueId: number) =>
    (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } })).status_code;
  const errorsOf = (body: unknown) => (body as { errors: { code: string; message: string }[] }).errors;
  /** PDA 가 「받기 전 출고」를 고르는 목록 — 단말 창고에서 나간 피킹 출고. */
  const awaiting = async () => (await request(app.getHttpServer()).get('/api/logistics/goods-issues')
    .query({ sourceWarehouseId: Number(w.MAT.warehouseId), sourceDocumentTypeCode: 'PICKING_ORDER', awaitingShopfloorReceiptOnly: true, size: 200 })
    .set('Authorization', `Bearer ${tokens.own}`).expect(200)).body.items.map((row: { goodsIssueId: number }) => row.goodsIssueId) as number[];
  async function receive(goodsIssueId: number): Promise<number> {
    const issued = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId }, orderBy: { line_no: 'asc' } });
    const res = await request(app.getHttpServer())
      .post(`/api/logistics/replenishment-requests/arrivals/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        businessDate: '2026-11-06', receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: issued.map((l) => ({
          goodsIssueLineId: Number(l.goods_issue_line_id), itemId: Number(l.item_id), lotId: Number(l.lot_id), uomId: Number(l.uom_id),
          issuedQty: l.issue_qty.toNumber(), receivedQty: l.issue_qty.toNumber(),
        })),
      })
      .expect(201);
    return res.body.shopfloorReceipt.shopfloorReceiptId as number;
  }

  it('⭐ 받기 전 출고를 취소하면 재고가 자재 창고로 돌아오고 같은 지시서로 바로 다시 출고한다', async () => {
    const source = await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE');
    const { id, requestId } = await ship('X', 30);
    expect([await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'X', 'IN_TRANSIT')]).toEqual([source - 30, 30]);
    expect(await awaiting()).toContain(id);
    const order = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });

    const { body } = await expectOnceAfterFailure(prisma, sameKey(() => sendCancel(id, 'own', randomUUID())), 200);

    expect(contractValidator(CONTRACT, CANCEL)(body)).toBe(true);
    expect(body).toMatchObject({
      goodsIssueId: id, statusCode: 'CANCELLED', pickingOrderId: Number(order.picking_order_id), pickingOrderStatusCode: 'REGISTERED', repickable: true,
    });
    expect([await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'X', 'IN_TRANSIT')]).toEqual([source, 0]);
    const lines = await prisma.picking_line.findMany({ where: { picking_order_id: order.picking_order_id } });
    expect(lines.map((line) => line.picked_qty.toNumber())).toEqual([30]);
    const requested = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } });
    expect(requested.map((line) => [line.requested_qty.toNumber(), line.issued_qty.toNumber()])).toEqual([[30, 0]]);
    expect(await awaiting()).not.toContain(id);

    const again = (await fx.issue(requestId, 30)).body.goodsIssue.goodsIssueId as number;
    expect(again).not.toBe(id);
    expect([await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'X', 'IN_TRANSIT')]).toEqual([source - 30, 30]);
    expect(await awaiting()).toContain(again);
  });

  it('취소한 사번 · 단말 · 사유가 남고 물류 전표 조회에 작업자 이름이 보이며, 받기 전 취소는 ERP 로 보낼 것이 없다', async () => {
    const { id } = await ship('Y', 10);

    const { body } = await cancelByPda(id, 200);

    const trace = await prisma.document_cancellation.findMany({ where: { document_type_code: 'GOODS_ISSUE', document_id: BigInt(id) } });
    expect(trace).toMatchObject([{
      previous_status_code: 'POSTED', reason_detail: REASON, cancelled_by: null, cancelled_worker_id: workerId, cancelled_terminal_id: terminalIds.own,
    }]);
    expect(trace[0].cancelled_at.toISOString()).toBe(body.cancelledAt);
    const audit = await prisma.audit_event.findMany({ where: { target_type_code: 'GOODS_ISSUE', target_id: BigInt(id), event_type_code: 'CANCEL' } });
    expect(audit).toMatchObject([{ terminal_id: terminalIds.own, after_value: { workerNo: WORKER_NO, operationKey: CANCEL } }]);
    const detail = await request(app.getHttpServer()).get(`/api/logistics/document-progress/GOODS_ISSUE/${id}`).set('Cookie', fx.cookie).expect(200);
    const steps = detail.body.steps as { stepCode: string; actorName?: string; inventoryTransactionNo?: string }[];
    expect(steps.find((step) => step.stepCode === 'CANCELLED')).toMatchObject({ actorName: '창고 작업자', inventoryTransactionNo: expect.stringMatching(/-R$/) });
    const list = await request(app.getHttpServer()).get('/api/logistics/goods-issues')
      .query({ sourceWarehouseId: Number(w.MAT.warehouseId), size: 200 }).set('Authorization', `Bearer ${tokens.own}`).expect(200);
    expect(contractValidator(CONTRACT, 'GET /logistics/goods-issues')(list.body)).toBe(true);
    expect(list.body.items.find((row: { goodsIssueId: number }) => row.goodsIssueId === id))
      .toMatchObject({ cancelledAt: body.cancelledAt, cancelledByName: '창고 작업자', cancelReason: REASON });
    const ledgers = await prisma.inventory_transaction.findMany({ where: { source_document_type_code: 'GOODS_ISSUE', source_document_id: BigInt(id) } });
    expect(ledgers).toHaveLength(2);
    expect(await prisma.integration_message.count({
      where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: { in: ledgers.map((ledger) => ledger.inventory_transaction_id) } },
    })).toBe(0);
  });

  it('⭐ 생산 창고가 받은 출고는 거절하고, 수령을 취소하면 취소된다', async () => {
    const source = await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE');
    const { id } = await ship('Y', 4);
    const receiptId = await receive(id);

    const refused = await cancelByPda(id, 409);

    expect(contractValidator(CONTRACT, CANCEL, 409)(refused.body)).toBe(true);
    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: '생산 창고가 받은 출고입니다. 생산창고 입고(수령)를 먼저 취소하세요.' })]);
    expect([await statusOf(id), await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE')]).toEqual(['POSTED', source - 4]);

    const receipt = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receiptId } });
    await request(app.getHttpServer()).post(`/api/logistics/shopfloor-receipts/${receiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID()).send({ versionNo: receipt.version_no, cancelReason: '잘못 받음' }).expect(200);
    await cancelByPda(id, 200);
    expect([await statusOf(id), await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE')]).toEqual(['CANCELLED', source]);
  });

  it('⛔ 다른 창고나 창고 없는 PDA · POP 과 계정은 취소하지 못한다', async () => {
    const { id } = await ship('Z', 5);
    const OWN_ONLY = '지금 작업 창고에서 나간 출고만 취소할 수 있습니다.';

    for (const pda of ['other', 'none', 'popOther', 'popNone'] as const) {
      expect(errorsOf((await cancelByPda(id, 401, pda)).body)).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: OWN_ONLY })]);
    }
    const bySession = await request(app.getHttpServer()).post(`/api/logistics/goods-issues/${id}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({ cancelReason: REASON }).expect(403);
    expect(errorsOf(bySession.body)).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED' })]);
    expect([await statusOf(id), await stockOf(w.PROD.warehouseId, 'Z', 'IN_TRANSIT')]).toEqual(['POSTED', 5]);

    await cancelByPda(id, 200);
  });

  it('⛔ 관리웹 취소 결재가 진행 중이면 거절한다', async () => {
    const { id } = await ship('Z', 6);
    const version = (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).version_no;
    await request(app.getHttpServer()).post(`/api/logistics/document-progress/GOODS_ISSUE/${id}:request-cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(version)).send({ reason: '잘못 보냄' }).expect(202);

    const refused = await cancelByPda(id, 409);

    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'CANCEL_IN_PROGRESS' })]);
    expect([await statusOf(id), await stockOf(w.PROD.warehouseId, 'Z', 'IN_TRANSIT')]).toEqual(['CANCEL_REQUESTED', 6]);
  });

  it('이미 취소한 출고는 다시 취소되지 않고, 같은 멱등 키로 다시 보내면 같은 답을 받는다', async () => {
    const source = await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE');
    const { id } = await ship('X', 7);
    const key = randomUUID();

    const first = await cancelByPda(id, 200, 'own', key);
    const replayed = await cancelByPda(id, 200, 'own', key);
    const second = await cancelByPda(id, 409);

    expect(replayed.body).toEqual(first.body);
    expect(errorsOf(second.body)).toEqual([expect.objectContaining({ code: 'ALREADY_CANCELLED' })]);
    expect(await stockOf(w.MAT.warehouseId, 'X', 'AVAILABLE')).toBe(source);
    expect(await prisma.document_cancellation.count({ where: { document_type_code: 'GOODS_ISSUE', document_id: BigInt(id) } })).toBe(1);
  });

  it('묶음 출고는 통째로 취소되고 묶음 라벨 목록에서 빠진다', async () => {
    const moving = await stockOf(w.PROD.warehouseId, 'X', 'IN_TRANSIT');
    const { id } = await ship('X', 8);
    await prisma.goods_issue.update({ where: { goods_issue_id: id }, data: { bundled: true } });
    const bundles = async () => (await request(app.getHttpServer()).get('/api/logistics/goods-issue-bundles')
      .query({ plantId: Number(fx.ids.p1), size: 200 }).set('Authorization', `Bearer ${tokens.pop}`).expect(200)).body.items.map((row: { goodsIssueId: number }) => row.goodsIssueId) as number[];
    expect(await bundles()).toContain(id);

    await cancelByPda(id, 200);

    expect(await bundles()).not.toContain(id);
    expect(await stockOf(w.PROD.warehouseId, 'X', 'IN_TRANSIT')).toBe(moving);
  });

  it('⛔ 판정이 막는 사유는 PDA 취소도 막는다 — 후속 문서가 있는 출고', async () => {
    const { id } = await ship('Z', 3);
    const successor = await prisma.picking_order.create({ data: {
      picking_order_no: `${PREFIX}-SUC`, picking_type_code: 'MATERIAL', source_document_type_code: 'GOODS_ISSUE', source_document_id: BigInt(id),
      warehouse_id: w.PROD.warehouseId, status_code: 'REGISTERED',
    } });

    const refused = await cancelByPda(id, 409);

    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'SUCCESSOR_EXISTS' })]);
    expect(await statusOf(id)).toBe('POSTED');
    await prisma.picking_order.delete({ where: { picking_order_id: successor.picking_order_id } });
  });

  it('⛔ 피킹 출고가 아닌 출고는 거절한다', async () => {
    const issue = await prisma.goods_issue.create({ data: {
      goods_issue_no: `${PREFIX}-ETC`, issue_type_code: 'OTHER', source_document_type_code: 'MANUAL', source_document_id: 1n,
      source_warehouse_id: w.MAT.warehouseId, issued_at: new Date(), status_code: 'POSTED',
    } });

    const refused = await cancelByPda(Number(issue.goods_issue_id), 400);

    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'TYPE_NOT_CANCELABLE' })]);
    expect(await statusOf(Number(issue.goods_issue_id))).toBe('POSTED');
  });
});
