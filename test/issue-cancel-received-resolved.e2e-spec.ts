/**
 * 받았거나 이동 중 남은 양을 처리한 출고는 취소하지 않는다(PDA 출고 취소 부작용 점검에서 재현 · 2026-12-25) — 결재 취소와 PDA 취소가 같은 판정을 쓴다.
 * - 이동 중이 아닌 출고(자재 창고가 아닌 창고 → 생산 창고)도 받았으면 수령 취소가 먼저다 — 되돌리면 수령 전표와 대기 적치 지시가 없는 재고를 가리킨다.
 * - 이동 중 남은 양을 분실 · 되돌림 처리했으면 되돌리지 않는다 — 되돌린 양이 두 번 돌아오거나 분실 결재가 갈 곳을 잃는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { IN_TRANSIT_RESOLVED_MESSAGE, RECEIVED_MESSAGE } from '../src/logistics/document-progress/cancel-eligibility.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { removeRoute, seedRoute } from './approval-request.fixture';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `ICR${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;

describe('받았거나 이동 중 남은 양을 처리한 출고의 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const tokens: Record<string, string> = {};
  let lossRouteId: bigint;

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
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    const base = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['W-01-13', 'W-01-07', 'W-CO-09'].map((permission_code) => ({ role_id: base.role_id, permission_code })) });
    for (const key of ['MAT', 'GEN']) {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${PREFIX}-T-${key}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: w[key].warehouseId,
      } });
      tokens[key] = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1) });
    }
    // 분실 처리는 재고 조정 결재선을 탄다.
    lossRouteId = await seedRoute(prisma, 'INVENTORY_ADJUSTMENT', [fx.ids.user]);
    await fx.stock(w.GEN, 'X', 100);
    await fx.stock(w.MAT, 'Y', 100);
  });

  afterAll(async () => {
    await prisma.document_cancellation.deleteMany({ where: { worker: { worker_no: WORKER_NO } } });
    await prisma.in_transit_resolution.deleteMany({ where: { reason: { startsWith: PREFIX } } });
    const lossType = { approval_type_code: 'INVENTORY_ADJUSTMENT', requested_by: fx.ids.replenishmentUser };
    await prisma.approval_step.deleteMany({ where: { approval_request: lossType } });
    await prisma.approval_request.deleteMany({ where: lossType });
    await removeRoute(prisma, lossRouteId);
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  async function ship(item: ItemKey, qty: number, source: Place): Promise<number> {
    await fx.manage(w.PROD.warehouseId, item, source.warehouseId);
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item, qty, source: source.warehouseId }] }).expect(201);
    const requestId = BigInt(res.body.requests[0].materialIssueRequestId);
    await fx.pick(requestId, qty);
    return (await fx.issue(requestId, qty)).body.goodsIssue.goodsIssueId as number;
  }
  const errorsOf = (body: unknown) => (body as { errors: { code: string; message: string }[] }).errors;
  const cancelByPda = (goodsIssueId: number, status: number, pda: 'MAT' | 'GEN') =>
    request(app.getHttpServer()).post(`/api/logistics/goods-issues/${goodsIssueId}:cancel`)
      .set('Authorization', `Bearer ${tokens[pda]}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ cancelReason: '잘못 확정함' }).expect(status);
  const issueOf = (goodsIssueId: number) => prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId } });
  const requestCancel = async (goodsIssueId: number) =>
    request(app.getHttpServer()).post(`/api/logistics/document-progress/GOODS_ISSUE/${goodsIssueId}:request-cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String((await issueOf(goodsIssueId)).version_no))
      .send({ reason: '잘못 보냄' }).expect(400);
  /** 결재 취소 요청과 PDA 취소가 같은 사유로 막힌다. */
  async function expectBothRefused(goodsIssueId: number, pda: 'MAT' | 'GEN', message: string): Promise<void> {
    const refused = [expect.objectContaining({ code: 'STATE_LOCKED', message })];
    expect(errorsOf((await requestCancel(goodsIssueId)).body)).toEqual(refused);
    expect(errorsOf((await cancelByPda(goodsIssueId, 409, pda)).body)).toEqual(refused);
    expect((await issueOf(goodsIssueId)).status_code).toBe('POSTED');
  }
  const stockOf = async (warehouseId: bigint, item: ItemKey, status: string) =>
    (await prisma.inventory_balance.aggregate({
      where: { warehouse_id: warehouseId, item_id: fx.items[item], inventory_status_code: status }, _sum: { on_hand_qty: true },
    }))._sum.on_hand_qty?.toNumber() ?? 0;

  /** 이동 중 남은 양 처리(W-02-12) — 분실은 결재 번호를 돌려준다. */
  async function resolve(goodsIssueId: number, resolutionCode: 'LOST' | 'RETURN_TO_SENDER', qty: number): Promise<string | null> {
    const listed = await request(app.getHttpServer()).get('/api/inventory/in-transit').query({ plantId: Number(fx.ids.p1), size: 200 }).set('Cookie', fx.cookie).expect(200);
    const [line] = (listed.body.items as { documentId: number; documentLineId: number; versionNo: number }[]).filter((row) => row.documentId === goodsIssueId);
    const res = await request(app.getHttpServer()).post('/api/logistics/warehouse-movements/differences:resolve')
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        reason: `${PREFIX} 남은 양 처리`, businessDate: '2026-11-07', occurredAt: '2026-11-07T03:00:00.000Z',
        documentTypeCode: 'GOODS_ISSUE', documentLineId: line.documentLineId, versionNo: line.versionNo, resolutionCode, qty,
      })
      .expect(201);
    return res.body.approvalRequestNo as string | null;
  }

  it('⭐ 이동 중이 아닌 출고도 받았으면 거절하고, 수령을 취소하면 취소된다', async () => {
    const id = await ship('X', 9, w.GEN);
    expect((await issueOf(id)).in_transit).toBe(false);
    const issued = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: id } });
    const received = await request(app.getHttpServer())
      .post(`/api/logistics/replenishment-requests/arrivals/${id}:receive`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
      .send({
        businessDate: '2026-11-06', receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(),
        lines: issued.map((l) => ({
          goodsIssueLineId: Number(l.goods_issue_line_id), itemId: Number(l.item_id), lotId: Number(l.lot_id), uomId: Number(l.uom_id),
          issuedQty: l.issue_qty.toNumber(), receivedQty: l.issue_qty.toNumber(),
        })),
      })
      .expect(201);
    const receiptId = received.body.shopfloorReceipt.shopfloorReceiptId as number;
    const tasks = async () => (await prisma.putaway_task.findMany({ where: { shopfloor_receipt_line: { shopfloor_receipt_id: receiptId } } })).map((t) => t.status_code);
    expect(await tasks()).toEqual(['PENDING']);

    await expectBothRefused(id, 'GEN', RECEIVED_MESSAGE);
    expect([await stockOf(w.GEN.warehouseId, 'X', 'AVAILABLE'), await tasks()]).toEqual([91, ['PENDING']]);

    const receipt = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: receiptId } });
    await request(app.getHttpServer()).post(`/api/logistics/shopfloor-receipts/${receiptId}:cancel`)
      .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID()).send({ versionNo: receipt.version_no, cancelReason: '잘못 받음' }).expect(200);
    await cancelByPda(id, 200, 'GEN');
    expect([await stockOf(w.GEN.warehouseId, 'X', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'X', 'AVAILABLE'), await tasks()]).toEqual([100, 0, ['CANCELLED']]);
  });

  it('⭐ 이동 중 남은 양을 되돌림 처리한 출고는 거절한다 — 되돌린 양이 두 번 돌아오지 않는다', async () => {
    const id = await ship('Y', 10, w.MAT);
    await resolve(id, 'RETURN_TO_SENDER', 3);

    await expectBothRefused(id, 'MAT', IN_TRANSIT_RESOLVED_MESSAGE);
    expect([await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')]).toEqual([93, 7]);
  });

  it('⭐ 분실 처리 결재 중인 출고는 거절하고, 결재가 반려되면 취소된다', async () => {
    const id = await ship('Y', 5, w.MAT);
    const approvalRequestNo = await resolve(id, 'LOST', 2) as string;

    await expectBothRefused(id, 'MAT', IN_TRANSIT_RESOLVED_MESSAGE);

    const approval = await prisma.approval_request.findUniqueOrThrow({ where: { approval_request_no: approvalRequestNo } });
    const detail = await request(app.getHttpServer()).get(`/api/app/approval-requests/${approval.approval_request_id}`).set('Cookie', fx.cookie).expect(200);
    await request(app.getHttpServer()).post(`/api/app/approval-requests/${approval.approval_request_id}:reject`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', detail.headers.etag as string).send({ comment: '다시 확인' }).expect(200);
    await cancelByPda(id, 200, 'MAT');
    expect([await stockOf(w.MAT.warehouseId, 'Y', 'AVAILABLE'), await stockOf(w.PROD.warehouseId, 'Y', 'IN_TRANSIT')]).toEqual([93, 7]);
  });
});
