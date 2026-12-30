/**
 * 출고 지시 실행(PICK-ISSUE-01) — 피킹 출고가 «원천 전표»에 남기는 자국 셋.
 *   P-14 전량 출고면 피킹 지시를 닫는다(부분 출고면 열어 둔다)
 *   P-15 도착지를 비워 보내면 서버가 출고요청의 도착 위치로 채워 원장에 `to` 를 싣는다
 *   P-16 기출고(`material_issue_request_line.issued_qty`)를 올리고 전 라인이 다 나가면 요청을 닫는다
 * 배정 규칙 자체는 `production-work-order-picking.e2e-spec.ts` 가 본다.
 *
 * 피처 008(omf-all-around#289): 픽스처 LOT 재고(5000)보다 적게 내므로 아래 출고는 모두 «부분 출고»다 — 출고 라인·
 * 출고 원장은 분할 LOT 을 낸다. 위치별 재고 합·지시·기출고 기대값은 그대로다(분할 원장은 같은 위치 안의 이동이다).
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { DocumentStateService } from '../src/core/document-state';
import { settleWorkOrderRequests } from '../src/core/material-issue/request-lifecycle';
import { SplitMaterialLotQueryService } from '../src/logistics/split-material-lot/split-material-lot-query.service';
import { withFailingPickingClose } from './support/fail-picking-close';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PICKING_SPLIT_SOURCE, splitLotWithin } from '../src/core/lot';
import { allocateStock } from '../src/core/picking';
import { ShopfloorReceiptCancelService } from '../src/logistics/shopfloor-receipt/shopfloor-receipt-cancel.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { CancelEligibilityService } from '../src/logistics/document-progress/cancel-eligibility.service';
import { lockCancelledIssuePicking, restoreCancelledIssue } from '../src/logistics/goods-issue/issue-cancel-restore';
import { withSlowGoodsIssue } from './support/slow-goods-issue';

const PREFIX = 'PIE2E';
const LOGIN_ID = 'e2e-pick-issue-probe';
const PASSWORD = 'PI-출고-비밀번호';
const ROLE = 'E2E_PICK_ISSUE';
const BUSINESS_DATE = '2026-09-15';
const OCCURRED_AT = '2026-09-15T02:00:00.000Z';
/** 5칸 자재 LOT 번호 — 분할 번호가 수량 칸을 바꾸는지 본다(피처 008 R-5). */
const LOT_NO = `${PREFIX}-A|5000|260731|SUP|0001`;
const SPLIT_NO = (qty: number) => new RegExp(`^${PREFIX}-A\\|${String(qty)}\\|260731\\|SUP\\|0001-S(\\d+)$`);

describe('피킹 출고가 원천 전표를 닫고 기출고를 올린다 (PICK-ISSUE-01)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let seq = 0;
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeFixtures();
  });

  // 열린 지시가 잡아 두고 아직 집지 않은 양은 배정에서 빠진다(사용자 결정 2026-12-21) — 시험마다 같은 재고에서 배정하게 앞 시험의 지시를 닫는다.
  beforeEach(() => prisma.picking_order.updateMany({ where: { warehouse: { plant_id: ids.plant }, status_code: 'REGISTERED' }, data: { status_code: 'CANCELLED' } }));

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it.each([true, false])('일반 출고(postImmediately=%s)는 커밋 중인 LOT 보류를 기다린 뒤 거절한다', async (immediate) => {
    const { order, lines } = await releaseAndPick(100, 100);
    const registered = immediate ? null : await issue(order, lines, 100).send({ postImmediately: false }).expect(201);
    const before = await onHand(ids.materialLocation);
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${ids.lot} FOR UPDATE`;
      await tx.lot_hold.create({ data: { lot_id: ids.lot, reason_code: 'OTHER', status_code: 'HELD', held_at: new Date(), held_worker_id: ids.worker } });
      // 상태는 NORMAL 로 둔다 — 상태 검사만으로 놓치는 미해제 보류를 검증한다.
      ready();
      await gate;
    }, { timeout: 20_000 });
    // 실패 시에도 holder 의 rejection 을 처리하고 반드시 잠금을 해제한다.
    void holder.catch(() => undefined);
    let sent: Promise<request.Response> | undefined;
    try {
      await Promise.race([locked, holder]);
      sent = immediate ? issue(order, lines, 100).then((r) => r) : request(app.getHttpServer())
        .post(`/api/logistics/goods-issues/${String(registered?.body.goodsIssue.goodsIssueId)}:post`)
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1')
        .send({ businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }).then((r) => r);
      const deadline = Date.now() + 10_000;
      let waiting = false;
      while (Date.now() < deadline) {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`;
        if (row.n > 0) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      release();
      await holder;
      const response = await sent;
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'lines[0].lotId', code: 'STATE_LOCKED' })]));
      expect(await onHand(ids.materialLocation)).toBe(before);
      expect(await prisma.goods_issue.count({ where: { source_document_type_code: 'PICKING_ORDER', source_document_id: order, status_code: 'POSTED' } })).toBe(0);
      expect((await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: lines[0] } })).picked_qty.toNumber()).toBe(100);
    } finally {
      release();
      await holder;
      if (sent) await sent;
      await prisma.lot_hold.deleteMany({ where: { lot_id: ids.lot, reason_code: 'OTHER' } });
    }
  });

  it('PDA6 같은 초기 수량의 동시 피킹은 하나만 성공하고 나머지는 충돌한다', async () => {
    const { order, lines } = await releaseAndPick(600, 0);
    const results = await Promise.all([10, 20, 30, 40, 50, 60].map((pickedQty) =>
      request(app.getHttpServer())
        .post(`/api/logistics/picking-orders/${String(order)}/lines/${String(lines[0])}:pick`)
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
        .send({ pickedQty, expectedPickedQty: 0, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }),
    ));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    const winner = results.findIndex((r) => r.status === 200);
    const saved = await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: lines[0] } });
    expect(saved.picked_qty.toNumber()).toBe([10, 20, 30, 40, 50, 60][winner]);
    const retry = await request(app.getHttpServer())
      .post(`/api/logistics/picking-orders/${String(order)}/lines/${String(lines[0])}:pick`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
      .send({ pickedQty: 70, expectedPickedQty: saved.picked_qty.toNumber(), businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT });
    expect({ status: retry.status, body: retry.status === 200 ? null : retry.body }).toEqual({ status: 200, body: null });
    expect((await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: lines[0] } })).picked_qty.toNumber()).toBe(70);
  });

  it('PDA6 같은 출고를 동시 확정하면 전표 하나만 전기한다', async () => {
    const { order, lines } = await releaseAndPick(100);
    const before = await onHand(ids.materialLocation);
    const results = await Promise.all(Array.from({ length: 6 }, () => issue(order, lines)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(await onHand(ids.materialLocation)).toBe(before - 100);
  });

  it('PDA6 부분 출고 동시 확정의 합계는 피킹량을 넘지 않는다', async () => {
    const { order, lines } = await releaseAndPick(100, 50);
    const before = await onHand(ids.materialLocation);
    const results = await Promise.all(Array.from({ length: 6 }, () => issue(order, lines, 10)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 400]);
    expect(await onHand(ids.materialLocation)).toBe(before - 50);
  });

  it('PDA6 다른 기기의 부분 출고 후 전체 재출고를 막고 잔여량은 출고한다', async () => {
    const { order, lines } = await releaseAndPick(100, 50);
    const before = await onHand(ids.materialLocation);
    await issue(order, lines, 30).expect(201);
    const detail = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${String(order)}`).set('Cookie', cookie).expect(200);
    expect(detail.body.lines[0].issuedQty).toBe(30);
    const stale = await issue(order, lines, 50);
    expect(stale.status).toBe(400);
    expect(stale.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].issueQty', code: 'RANGE' })]);
    expect(await onHand(ids.materialLocation)).toBe(before - 30);
    await issue(order, lines, 20).expect(201);
    expect(await onHand(ids.materialLocation)).toBe(before - 50);
  });

  it('PDA6 초과한 출고 줄을 모두 특정하고 정상 줄도 포함해 전체를 롤백한다', async () => {
    const { order, lines } = await releaseAndPick(100, 50);
    const extra = await prisma.picking_line.create({ data: {
      picking_order_id: order, line_no: 2, item_id: ids.item, lot_id: ids.lot,
      location_id: ids.materialLocation, planned_qty: 50, picked_qty: 0, uom_id: ids.uom, status_code: 'REGISTERED',
    } });
    await issue(order, lines, 30).expect(201);
    const before = await onHand(ids.materialLocation);
    const response = await issue(order, [lines[0], extra.picking_line_id], 50).expect(400);
    expect(response.body.errors.map((e: { field: string }) => e.field)).toEqual(['lines[0].issueQty', 'lines[1].issueQty']);
    expect(await onHand(ids.materialLocation)).toBe(before);
    // 첫 줄 10은 가능해도 두 번째 줄이 실패하면 첫 줄도 출고되지 않는다.
    const mixed = await issue(order, [lines[0], extra.picking_line_id], 10).expect(400);
    expect(mixed.body.errors.map((e: { field: string }) => e.field)).toEqual(['lines[1].issueQty']);
    expect(await onHand(ids.materialLocation)).toBe(before);
  });

  it('PDA6 서로 다른 요청의 같은 LOT 출고는 재고가 충분하면 모두 성공한다', async () => {
    const orders = [];
    for (let i = 0; i < 6; i += 1) orders.push(await releaseAndPick(100, 10));
    const before = await onHand(ids.materialLocation);
    const results = await Promise.all(orders.map(({ order, lines }) => issue(order, lines, 10)));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);
    expect(await onHand(ids.materialLocation)).toBe(before - 60);
  });

  it('PDA6 등록만 한 전표도 전기 시점의 잔여 피킹량을 다시 검사한다', async () => {
    const { order, lines } = await releaseAndPick(100, 50);
    const registered = await issue(order, lines, 50).send({ postImmediately: false }).expect(201);
    await issue(order, lines, 30).expect(201);
    const before = await onHand(ids.materialLocation);
    await request(app.getHttpServer())
      .post(`/api/logistics/goods-issues/${String(registered.body.goodsIssue.goodsIssueId)}:post`)
      .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1')
      .send({ businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }).expect(400);
    expect(await onHand(ids.materialLocation)).toBe(before);
  });

  it('생산창고 출고는 WIP 없이 수령하고 기존 POP 수령 조회와 투입으로 이어지며, 투입한 뒤에는 수령을 취소하지 못한다', async () => {
    await prisma.warehouse.update({
      where: { warehouse_id: ids.materialWarehouse }, data: { warehouse_type_code: 'PRODUCTION' },
    });
    try {
      const { order, lines, requestId, workOrderId } = await releaseAndPick(100, undefined, null);
      const requestRow = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } });
      expect(requestRow.destination_location_id).toBeNull();
      const sourceBefore = await onHand(ids.materialLocation);
      const wipBefore = await onHand(ids.wipLocation);
      const posted = await issue(order, lines).expect(201);
      expect(posted.body.goodsIssue).toMatchObject({ statusCode: 'POSTED', destinationTypeCode: null, destinationId: null });
      expect(await ledgerLines(posted.body.goodsIssue.goodsIssueId)).toEqual([
        expect.objectContaining({ from_location_id: ids.materialLocation, to_location_id: null }),
      ]);
      expect(await onHand(ids.materialLocation)).toBe(sourceBefore - 100);
      expect(await onHand(ids.wipLocation)).toBe(wipBefore);
      const lotId = posted.body.lines[0].lotId as number;
      const issueId = posted.body.goodsIssue.goodsIssueId as number;
      const pending = await request(app.getHttpServer())
        .get('/api/logistics/goods-issues').query({ lotId, awaitingShopfloorReceiptOnly: true })
        .set('Cookie', cookie).expect(200);
      expect(pending.body.items).toEqual([expect.objectContaining({ goodsIssueId: issueId })]);

      const receiptBody = {
        goodsIssueId: issueId, workOrderId: Number(workOrderId),
        receivedAt: OCCURRED_AT, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
        lines: [{ goodsIssueLineId: posted.body.lines[0].goodsIssueLineId, lotId, itemId: Number(ids.item),
          uomId: Number(ids.uom), issuedQty: 100, receivedQty: 95, varianceReasonCode: 'DAMAGED_IN_TRANSIT' }],
      };
      const receive = (body: object) => request(app.getHttpServer()).post('/api/logistics/shopfloor-receipts')
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`).send(body);
      const otherWorkOrder = await workOrder(null);
      const wrong = await receive({ ...receiptBody, workOrderId: Number(otherWorkOrder) }).expect(400);
      expect(wrong.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'workOrderId' })]));
      await receive({ ...receiptBody, destinationLocationId: Number(ids.wipLocation) }).expect(400);
      await receive({ ...receiptBody, lines: [{ ...receiptBody.lines[0], receivedQty: 101 }] }).expect(400);

      const receipts = await Promise.all([receive(receiptBody), receive(receiptBody)]);
      expect(receipts.map((result) => result.status).sort()).toEqual([201, 400]);
      const received = receipts.find((result) => result.status === 201)?.body;
      if (received === undefined) throw new Error('수령 응답이 없습니다.');
      expect(received.shopfloorReceipt).toMatchObject({ destinationLocationId: null, workOrderId: Number(workOrderId) });
      expect(received.lines).toEqual([expect.objectContaining({ lotId, receivedQty: 95 })]);
      const eligibility = await app.get(CancelEligibilityService).evaluate(prisma, 'GOODS_ISSUE', BigInt(issueId));
      expect(eligibility).toMatchObject({ cancellable: false, cancelBlockedReasonCode: 'STATE_LOCKED' });
      const available = await request(app.getHttpServer()).get('/api/logistics/shopfloor-receipts')
        .query({ workOrderId: Number(workOrderId) }).set('Cookie', cookie).expect(200);
      expect(available.body.items).toEqual([expect.objectContaining({
        destinationLocationId: null, lines: [expect.objectContaining({ lotId, receivedQty: 95 })],
      })]);

      const consumed = await request(app.getHttpServer()).post('/api/production/material-consumptions')
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
        .send({ workOrderId: Number(workOrderId), lotId, itemId: Number(ids.item), uomId: Number(ids.uom), inputQty: 60, occurredAt: OCCURRED_AT })
        .expect(201);
      expect(consumed.body.shopfloorReceiptLineId).toBe(received.lines[0].shopfloorReceiptLineId);
      expect(await onHand(ids.materialLocation)).toBe(sourceBefore - 100);
      expect(await onHand(ids.wipLocation)).toBe(wipBefore);

      // 투입 스캔은 원장을 움직이지 않는다 — 수령 취소가 투입 기록을 안 보면 수령만 사라지고 투입은 남는다.
      const user = await prisma.app_user.findUniqueOrThrow({ where: { login_id: LOGIN_ID } });
      const { lot_no: lotNo } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
      const cancelReceipt = () => app.get(ShopfloorReceiptCancelService).cancel(
        received.shopfloorReceipt.shopfloorReceiptId, { versionNo: received.shopfloorReceipt.versionNo, cancelReason: '잘못 받음' }, { appUserId: Number(user.app_user_id) });
      await expect(cancelReceipt()).rejects.toMatchObject({ errors: [expect.objectContaining({
        code: 'STATE_LOCKED', message: `투입한 LOT 이 있어 수령을 취소할 수 없습니다. 투입을 먼저 취소하세요. LOT: ${lotNo}`,
      })] });
      // 투입 취소가 원 투입에 남기는 상태 — 취소한 투입은 수령을 붙잡지 않는다.
      await prisma.material_consumption.update({ where: { material_consumption_id: consumed.body.materialConsumptionId }, data: { status_code: 'CANCELLED' } });
      expect((await cancelReceipt()).shopfloorReceipt.statusCode).toBe('CANCELLED');
    } finally {
      await prisma.warehouse.update({
        where: { warehouse_id: ids.materialWarehouse }, data: { warehouse_type_code: 'MATERIAL' },
      });
    }
  });

  it.each([true, false])('확정 경로(%s) — 버전 규칙과 재확정 거절, 기출고 한 번 가산', async (immediate) => {
    const { order, lines, requestId } = await releaseAndPick(100);
    const created = await issue(order, lines).send({ postImmediately: immediate }).expect(201);
    const id = created.body.goodsIssue.goodsIssueId;
    const post = (version: string) => request(app.getHttpServer())
      .post(`/api/logistics/goods-issues/${String(id)}:post`).set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID()).set('If-Match', version)
      .send({ businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT });
    expect((await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).version_no).toBe(1);
    if (!immediate) await post('1').expect(200);
    const saved = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    expect(saved.version_no).toBe(immediate ? 1 : 2);
    await post(String(saved.version_no)).expect(400);
    expect((await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } })).map((l) => l.issued_qty.toNumber())).toEqual([100]);
  });

  it.each([true, false])('확정 경로(%s) — 원장 이후 지시서 닫기 실패 시 전부 롤백', async (immediate) => {
    const { order, lines, requestId } = await releaseAndPick(100);
    const registered = immediate ? null : await issue(order, lines).send({ postImmediately: false }).expect(201);
    const before = { stock: await onHand(ids.materialLocation), children: await childLots(), splits: await splitLedgerCount() };
    await withFailingPickingClose(app.get(DocumentStateService), async () => {
      if (immediate) await issue(order, lines).expect(500);
      else await request(app.getHttpServer()).post(`/api/logistics/goods-issues/${String(registered?.body.goodsIssue.goodsIssueId)}:post`)
        .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('If-Match', '1')
        .send({ businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }).expect(500);
    });
    expect(await onHand(ids.materialLocation)).toBe(before.stock);
    expect(await childLots()).toEqual(before.children);
    expect(await splitLedgerCount()).toBe(before.splits);
    expect((await pickingOrder(order)).status_code).toBe('REGISTERED');
    expect((await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } })).status_code).toBe('REGISTERED');
    expect((await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } })).map((l) => l.issued_qty.toNumber())).toEqual([0]);
    const issues = await prisma.goods_issue.findMany({ where: { source_document_type_code: 'PICKING_ORDER', source_document_id: order } });
    expect(issues.map((i) => [i.status_code, i.version_no])).toEqual(immediate ? [] : [['REGISTERED', 1]]);
  });

  it('⭐ 전량 출고 — 지시가 닫히고, 도착지가 채워지고, 기출고가 오른다', async () => {
    const { order, lines, requestId } = await releaseAndPick(100);
    const before = { source: await onHand(ids.materialLocation), wip: await onHand(ids.wipLocation) };

    const created = await issue(order, lines).expect(201);
    expect(created.body.goodsIssue.statusCode).toBe('POSTED');
    // 피처 008 — LOT 재고 5000 중 100 이라 부분 출고다. 출고 라인은 분할 LOT 이다.
    expect(created.body.lines[0].splitFromLotId).toBe(Number(ids.lot));

    // P-15 — 화면은 도착지를 비워 보냈고 서버가 출고요청의 도착 위치로 채운다.
    expect(created.body.goodsIssue).toMatchObject({
      destinationTypeCode: 'LOCATION',
      destinationId: Number(ids.wipLocation),
    });
    const ledger = await ledgerLines(created.body.goodsIssue.goodsIssueId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      from_location_id: ids.materialLocation,
      to_location_id: ids.wipLocation,
      to_warehouse_id: ids.wipWarehouse,
    });
    // 원장 한 «행»에 from·to 가 같이 실린다 — 행이 늘지 않고 재고가 자리를 옮긴다.
    expect(await onHand(ids.materialLocation)).toBe(before.source - 100);
    expect(await onHand(ids.wipLocation)).toBe(before.wip + 100);

    // P-14 — 전 라인이 계획 수량만큼 나갔으므로 지시가 닫힌다.
    expect((await pickingOrder(order)).status_code).toBe('POSTED');
    // P-16 — 기출고가 오르고 요청도 닫힌다.
    const requestLines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request_id: requestId },
      orderBy: { line_no: 'asc' },
    });
    expect(requestLines.map((line) => line.issued_qty.toNumber())).toEqual([100]);
    expect((await prisma.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: requestId },
    })).status_code).toBe('POSTED');
  });

  it('⭐ 부분 출고 — 지시가 열려 있어 나머지를 집으러 돌아올 수 있다', async () => {
    const { order, lines, requestId } = await releaseAndPick(100, 40);

    await issue(order, lines, 40).expect(201);

    // 목록이 `statusCode=REGISTERED` 로 거르므로, 닫으면 남은 60 을 집을 길이 사라진다.
    expect((await pickingOrder(order)).status_code).toBe('REGISTERED');
    const requestLines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request_id: requestId },
    });
    expect(requestLines.map((line) => line.issued_qty.toNumber())).toEqual([40]);
    // 요청도 아직 안 닫힌다 — 40 < 100.
    expect((await prisma.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: requestId },
    })).status_code).toBe('REGISTERED');
  });

  it('기출고 누계가 요청 수량을 넘으면 400 이다 — CHECK 위반 500 이 아니다', async () => {
    const { order, lines, requestId } = await releaseAndPick(100);
    const before = await onHand(ids.materialLocation);
    // 요청 수량을 낮춰 「이미 대부분 나간」 상태를 만든다 — 계획 수량 100 이 남아 있다.
    await prisma.material_issue_request_line.updateMany({
      where: { material_issue_request_id: requestId },
      data: { requested_qty: 100, issued_qty: 90 },
    });

    const splitsBefore = await childLots();
    const splitLedgersBefore = await splitLedgerCount();

    const rejected = await issue(order, lines).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ code: 'RANGE' });
    // 400 이면 전기 자체가 없던 일이 된다 — 재고도 지시도 그대로다.
    expect(await onHand(ids.materialLocation)).toBe(before);
    // FR-002 — 기출고 검사는 분할·원장 «뒤»에 돈다. 한 트랜잭션이라 분할 LOT·분할 원장도 남지 않는다.
    expect(await childLots()).toEqual(splitsBefore);
    expect(await splitLedgerCount()).toBe(splitLedgersBefore);
    expect((await pickingOrder(order)).status_code).toBe('REGISTERED');
  });

  it.each(['DEFECTIVE', 'INSPECTION_PENDING'])(
    '⛔ %s LOT 은 생산 투입 출고가 400 STATE_LOCKED 다 — 재고·지시가 그대로다(omf-all-around#240)',
    async (status) => {
      const { order, lines } = await releaseAndPick(100);
      const before = await onHand(ids.materialLocation);
      await prisma.lot.update({ where: { lot_id: ids.lot }, data: { status_code: status } });
      try {
        const rejected = await issue(order, lines).expect(400);
        expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].lotId', code: 'STATE_LOCKED' });
        expect(await onHand(ids.materialLocation)).toBe(before);
        expect((await pickingOrder(order)).status_code).toBe('REGISTERED');
      } finally {
        await prisma.lot.update({ where: { lot_id: ids.lot }, data: { status_code: 'NORMAL' } });
      }
    },
  );

  it('출발 == 도착이면 도착지를 채우지 않는다 — 같은 자리 왕복 원장을 만들지 않는다', async () => {
    const { order, lines } = await releaseAndPick(100, 100, ids.materialLocation);
    const before = await onHand(ids.materialLocation);

    const created = await issue(order, lines).expect(201);

    expect(created.body.goodsIssue.destinationTypeCode).toBeNull();
    const ledger = await ledgerLines(created.body.goodsIssue.goodsIssueId);
    expect(ledger[0].to_location_id).toBeNull();
    expect(await onHand(ids.materialLocation)).toBe(before - 100);
  });

  it('묶음 출고 — 표시만 남고 박스 LOT 마다 라인과 재고가 그대로다', async () => {
    const { order, lines } = await releaseAndPick(100);
    const created = await issue(order, [lines[0], lines[0]], 50).send({ bundled: true }).expect(201);

    const issued = created.body.lines as { lotId: number; issueQty: number }[];
    expect(new Set(issued.map((line) => line.lotId)).size).toBe(2);
    expect(issued.map((line) => line.issueQty)).toEqual([50, 50]);
    const arrived = await prisma.inventory_balance.findMany({
      where: { location_id: ids.wipLocation, lot_id: { in: issued.map((line) => BigInt(line.lotId)) } },
    });
    expect(arrived.map((row) => row.on_hand_qty.toNumber())).toEqual([50, 50]);

    // 받는 쪽 목록에서 묶음과 보통 출고가 갈린다.
    const plain = await releaseAndPick(100);
    const other = await issue(plain.order, plain.lines).expect(201);
    const bundledOf = async (lotId: number) => {
      const found = await request(app.getHttpServer()).get('/api/logistics/goods-issues').query({ lotId }).set('Cookie', cookie).expect(200);
      return found.body.items.map((row: { bundled: boolean }) => row.bundled);
    };
    expect(await bundledOf(issued[0].lotId)).toEqual([true]);
    expect(await bundledOf(other.body.lines[0].lotId)).toEqual([false]);
  });

  it('피킹 출고가 아니면 묶음으로 보낼 수 없다 — 400 이고 출고가 생기지 않는다', async () => {
    const receipt = await prisma.goods_receipt.create({
      data: {
        goods_receipt_no: `${PREFIX}-GR${++seq}`, receipt_type_code: 'MATERIAL', plant_id: ids.plant,
        warehouse_id: ids.materialWarehouse, receipt_datetime: new Date(OCCURRED_AT), status_code: 'POSTED',
      },
    });
    const rejected = await issue(receipt.goods_receipt_id, []).send({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', bundled: true,
      lines: [{ itemId: Number(ids.item), lotId: Number(ids.lot), issueQty: 10, uomId: Number(ids.uom), sourceLocationId: Number(ids.materialLocation) }],
    }).expect(400);

    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'bundled', code: 'INVALID' })]);
    expect(await prisma.goods_issue.count({
      where: { source_document_type_code: 'GOODS_RECEIPT', source_document_id: receipt.goods_receipt_id },
    })).toBe(0);
  });

  it('⛔ 원천이 피킹 지시가 아니면 도착지를 채우지 않고 원천 전표도 안 건드린다', async () => {
    const receipt = await prisma.goods_receipt.create({
      data: {
        goods_receipt_no: `${PREFIX}-GR${++seq}`, receipt_type_code: 'MATERIAL', plant_id: ids.plant,
        warehouse_id: ids.materialWarehouse, receipt_datetime: new Date(OCCURRED_AT), status_code: 'POSTED',
      },
    });
    const created = await request(app.getHttpServer())
      .post('/api/logistics/goods-issues')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        issueTypeCode: 'SUPPLIER_RETURN',
        sourceDocumentTypeCode: 'GOODS_RECEIPT',
        sourceDocumentId: Number(receipt.goods_receipt_id),
        sourceWarehouseId: Number(ids.materialWarehouse),
        issuedAt: OCCURRED_AT,
        postImmediately: true,
        businessDate: BUSINESS_DATE,
        occurredAt: OCCURRED_AT,
        lines: [
          {
            itemId: Number(ids.item), lotId: Number(ids.lot), issueQty: 10,
            uomId: Number(ids.uom), sourceLocationId: Number(ids.materialLocation),
          },
        ],
      })
      .expect(201);

    expect(created.body.goodsIssue.destinationTypeCode).toBeNull();
    const ledger = await ledgerLines(created.body.goodsIssue.goodsIssueId);
    expect(ledger[0].to_location_id).toBeNull();
  });

  it('피킹 라인이 요청 라인을 안 가리키면 기출고를 올리지 않는다 — 짝을 지어내지 않는다', async () => {
    const { order, lines, requestId } = await releaseAndPick(100);
    await prisma.picking_line.updateMany({
      where: { picking_order_id: order },
      data: { material_issue_request_line_id: null },
    });

    await issue(order, lines).expect(201);

    const requestLines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request_id: requestId },
    });
    expect(requestLines.map((line) => line.issued_qty.toNumber())).toEqual([0]);
    // 요청은 안 닫히지만 지시는 닫힌다 — 두 판정의 축이 다르다(기출고 ↔ 계획 수량).
    expect((await prisma.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: requestId },
    })).status_code).toBe('REGISTERED');
    expect((await pickingOrder(order)).status_code).toBe('POSTED');
  });

  it('요청 라인이 0건이면 요청을 닫지 않는다 — 「다 나갔다」가 공허한 참이 된다', async () => {
    const { order, lines, requestId } = await releaseAndPick(100);
    await prisma.picking_line.updateMany({
      where: { picking_order_id: order },
      data: { material_issue_request_line_id: null },
    });
    await prisma.material_issue_request_line.deleteMany({
      where: { material_issue_request_id: requestId },
    });

    await issue(order, lines).expect(201);

    expect((await prisma.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: requestId },
    })).status_code).toBe('REGISTERED');
  });

  it('기출고 칸과 `shortage` 의 기출고가 같은 값을 낸다 — 두 벌이던 것이 한 벌이 된다(046)', async () => {
    const { order, lines, requestId, workOrderId } = await releaseAndPick(100);

    await issue(order, lines).expect(201);

    const shortage = await request(app.getHttpServer())
      .get(`/api/logistics/material-issue-requests/shortage?workOrderId=${String(workOrderId)}`)
      .set('Cookie', cookie)
      .expect(200);
    const line = shortage.body.items.find((row: { itemId: number }) => row.itemId === Number(ids.item));
    const requestLines = await prisma.material_issue_request_line.findMany({
      where: { material_issue_request_id: requestId },
    });
    expect(line.issuedQty).toBe(requestLines[0].issued_qty.toNumber());
  });

  describe('부분 출고 LOT 분할 (피처 008 · omf-all-around#289)', () => {
    it('US1-1·US1-2·US1-3·US1-4·US1-8 100 출고 — 분할 LOT 100 이 도착, 원래 LOT 은 출발에 남고, 계보·원천·원장·라인이 분할을 가리킨다', async () => {
      const { order, lines } = await releaseAndPick(100);
      const before = await lotStock(ids.lot);
      const pickedBefore = await parentPicked();

      const created = await issue(order, lines).expect(201);
      const [line] = created.body.lines as { goodsIssueLineId: number; lotId: number; lotNo: string; splitFromLotId: number; splitFromLotNo: string }[];
      // 응답 — 라인 LOT 은 분할 LOT, 원래 LOT 을 함께 싣는다(D-9).
      expect(line.lotId).not.toBe(Number(ids.lot));
      expect(line.lotNo).toMatch(SPLIT_NO(100));
      expect(line).toMatchObject({ splitFromLotId: Number(ids.lot), splitFromLotNo: LOT_NO });

      // US1-2·US1-4 — 부모·원천·상태·유효기한·생애는 부모, 입하 LOT 은 비움.
      const child = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(line.lotId) } });
      expect(child).toMatchObject({
        lot_no: line.lotNo, parent_lot_id: ids.lot, item_id: ids.item, uom_id: ids.uom, plant_id: ids.plant,
        source_type_code: 'GOODS_ISSUE_SPLIT', source_id: BigInt(line.goodsIssueLineId),
        status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE', expiry_date: new Date('2027-07-31T00:00:00.000Z'),
        inbound_lot_id: null,
      });
      expect(child.initial_qty.toNumber()).toBe(100);
      const relation = await prisma.lot_relation.findFirstOrThrow({ where: { target_lot_id: child.lot_id } });
      expect(relation).toMatchObject({
        source_lot_id: ids.lot, relation_type_code: 'SPLIT',
        source_event_type_code: 'GOODS_ISSUE_LINE', source_event_id: BigInt(line.goodsIssueLineId),
      });
      expect(relation.relation_qty.toNumber()).toBe(100);

      // US1-1·SC-002 — 분할 LOT 100 은 도착 위치, 원래 LOT 은 출발에 남고, 합은 출고 전과 같다.
      const after = await lotStock(ids.lot);
      const childStock = await lotStock(child.lot_id);
      expect(childStock).toEqual({ [String(ids.wipLocation)]: 100, [String(ids.materialLocation)]: 0 });
      expect(after[String(ids.materialLocation)]).toBe(before[String(ids.materialLocation)] - 100);
      expect(after[String(ids.materialLocation)] + 100).toBe(before[String(ids.materialLocation)]);

      // 원장 — 분할 원장 1건(원천 GOODS_ISSUE_SPLIT, 출발 위치 안 부모 → 분할) + 출고 원장 1건(분할 LOT), 라인 1:1.
      const issueId = BigInt(created.body.goodsIssue.goodsIssueId);
      const split = await prisma.inventory_transaction.findFirstOrThrow({
        where: { source_document_type_code: 'GOODS_ISSUE_SPLIT', source_document_id: issueId },
        include: { inventory_transaction_line: { orderBy: { line_no: 'asc' } } },
      });
      expect(split).toMatchObject({ transaction_type_code: 'LOT_SPLIT', transaction_no: `${created.body.goodsIssue.goodsIssueNo}-S` });
      expect(split.inventory_transaction_line.map((row) => [row.lot_id, row.from_location_id, row.to_location_id, row.qty.toNumber()])).toEqual([
        [ids.lot, ids.materialLocation, null, 100],
        [child.lot_id, null, ids.materialLocation, 100],
      ]);
      const issued = await prisma.inventory_transaction.findMany({
        where: { source_document_type_code: 'GOODS_ISSUE', source_document_id: issueId },
        include: { inventory_transaction_line: true },
      });
      expect(issued).toHaveLength(1);
      expect(issued[0].inventory_transaction_line.map((row) => row.lot_id)).toEqual([child.lot_id]);
      const issueLine = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: BigInt(line.goodsIssueLineId) } });
      expect(issueLine.lot_id).toBe(child.lot_id);
      expect(issueLine.inventory_transaction_line_id).toBe(issued[0].inventory_transaction_line[0].inventory_transaction_line_id);

      // US1-8 — 피킹 라인은 원래 LOT 그대로, picked 는 원래 LOT 행에서 소진돼 남지 않는다.
      expect((await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: lines[0] } })).lot_id).toBe(ids.lot);
      // (앞 시험이 집기만 하고 안 낸 picked 가 같은 행에 남아 있어 차이로 본다.)
      expect(await parentPicked()).toBe(pickedBefore - 100);
      expect((await pickingOrder(order)).status_code).toBe('POSTED');
    });

    it('US1-5 같은 LOT 의 두 번째 부분 출고는 다음 차례(-S{n+1})다', async () => {
      const first = await releaseAndPick(100, 60);
      const one = await issue(first.order, first.lines, 60).expect(201);
      const second = await releaseAndPick(100, 40);
      const two = await issue(second.order, second.lines, 40).expect(201);

      const n1 = Number(SPLIT_NO(60).exec(one.body.lines[0].lotNo)?.[1]);
      const n2 = Number(SPLIT_NO(40).exec(two.body.lines[0].lotNo)?.[1]);
      expect(n2).toBe(n1 + 1);
    });

    it('US1-7 한 출고에 부분 줄이 둘이면 줄마다 분할 LOT 이 하나씩 생긴다', async () => {
      const { order, lines } = await releaseAndPick(100);
      const created = await issue(order, [lines[0], lines[0]], 50).expect(201);

      const result = created.body.lines as { lotId: number; lotNo: string; splitFromLotId: number }[];
      expect(result).toHaveLength(2);
      expect(new Set(result.map((row) => row.lotId)).size).toBe(2);
      for (const row of result) {
        expect(row).toMatchObject({ splitFromLotId: Number(ids.lot) });
        expect(row.lotNo).toMatch(SPLIT_NO(50));
      }
      const ledger = await prisma.inventory_transaction_line.findMany({
        where: { inventory_transaction: { source_document_type_code: 'GOODS_ISSUE_SPLIT', source_document_id: BigInt(created.body.goodsIssue.goodsIssueId) } },
      });
      expect(ledger).toHaveLength(4);
    });

    it('US1-6 남은 재고 전량을 내면 분할하지 않는다 — 출고 라인은 원래 LOT 이다', async () => {
      const parentRow = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
      // 다른 위치에는 원래 LOT 재고가 없다(부분 출고는 분할 LOT 이 나갔다) — 출발 위치를 100 으로 맞춘다.
      const elsewhere = Object.entries(await lotStock(ids.lot)).filter(([location, qty]) => location !== String(ids.materialLocation) && qty !== 0);
      expect(elsewhere).toEqual([]);
      // 앞 시험이 집기만 하고 안 낸 picked 도 비운다 — 이 시험의 출고 하나만 남긴다.
      await prisma.inventory_balance.update({ where: { inventory_balance_id: parentRow.inventory_balance_id }, data: { on_hand_qty: 100, picked_qty: 0 } });
      try {
        const { order, lines } = await releaseAndPick(100);
        const created = await issue(order, lines).expect(201);

        expect(created.body.lines[0]).toMatchObject({ lotId: Number(ids.lot), lotNo: LOT_NO, splitFromLotId: null, splitFromLotNo: null });
        expect(await prisma.inventory_transaction.count({
          where: { source_document_type_code: 'GOODS_ISSUE_SPLIT', source_document_id: BigInt(created.body.goodsIssue.goodsIssueId) },
        })).toBe(0);
        expect((await lotStock(ids.lot))[String(ids.wipLocation)]).toBe(100);
      } finally {
        await prisma.inventory_balance.update({
          where: { inventory_balance_id: parentRow.inventory_balance_id },
          data: { on_hand_qty: parentRow.on_hand_qty, picked_qty: parentRow.picked_qty },
        });
      }
    });

    it('US5-1·US5-3·Q23 창고로 돌아온 분할 LOT 을 다시 부분 출고하면 그 분할 LOT 에서 -S1-S1 이 나온다 — 원래 LOT 과 합치지 않는다', async () => {
      const first = await releaseAndPick(100);
      const created = await issue(first.order, first.lines).expect(201);
      const childId = BigInt(created.body.lines[0].lotId);
      const childNo = created.body.lines[0].lotNo as string;
      // 생산 창고에 남은 분할 LOT 100 이 자재 창고로 돌아온 상태(재고 이동의 결과)를 세운다 — 분할 LOT 번호 그대로다.
      await prisma.inventory_balance.updateMany({ where: { lot_id: childId, location_id: ids.wipLocation }, data: { on_hand_qty: 0 } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: childId, location_id: ids.materialLocation }, data: { on_hand_qty: 100, picked_qty: 50 } });
      const parentBefore = await lotStock(ids.lot);

      const again = await releaseAndPick(100, 0);
      // 피킹이 돌아온 분할 LOT 을 집었다 — 피킹 라인 LOT 이 분할 LOT 이다.
      await prisma.picking_line.update({ where: { picking_line_id: again.lines[0] }, data: { lot_id: childId, picked_qty: 50 } });
      const resplit = await request(app.getHttpServer())
        .post('/api/logistics/goods-issues')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(again.order),
          sourceWarehouseId: Number(ids.materialWarehouse), issuedAt: OCCURRED_AT, postImmediately: true,
          businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
          lines: [{
            pickingLineId: Number(again.lines[0]), itemId: Number(ids.item), lotId: Number(childId), issueQty: 50,
            uomId: Number(ids.uom), sourceLocationId: Number(ids.materialLocation),
          }],
        })
        .expect(201);

      const grandchild = resplit.body.lines[0];
      const [, , , , childSerial] = childNo.split('|');
      expect(grandchild.lotNo).toBe(`${PREFIX}-A|50|260731|SUP|${childSerial}-S1`);
      expect(grandchild).toMatchObject({ splitFromLotId: Number(childId), splitFromLotNo: childNo });
      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(grandchild.lotId) } })).parent_lot_id).toBe(childId);
      // 남은 50 은 분할 LOT 으로 자재 창고에 남고, 원래 LOT 수량은 바뀌지 않는다(FR-015·016).
      expect((await lotStock(childId))[String(ids.materialLocation)]).toBe(50);
      expect(await lotStock(ids.lot)).toEqual(parentBefore);
    });

    it('R-13 LOT 상태 전이 영향의 출고량은 원래 LOT 의 분할 자손 출고를 함께 센다', async () => {
      const issuedFamily = await prisma.goods_issue_line.aggregate({
        where: { lot: { OR: [{ lot_id: ids.lot }, { parent_lot_id: ids.lot }, { parent_lot: { parent_lot_id: ids.lot } }] }, goods_issue: { status_code: 'POSTED' } },
        _sum: { issue_qty: true },
      });
      const response = await request(app.getHttpServer())
        .get(`/api/quality/lot-status-transitions?lotId=${String(ids.lot)}`)
        .set('Cookie', cookie)
        .expect(200);
      const hold = (response.body.transitions as { impact: { shippedQty: number } | null }[]).find((row) => row.impact !== null);
      const shipped = hold?.impact?.shippedQty;
      expect(shipped).toBeGreaterThan(0);
      expect(shipped).toBe(issuedFamily._sum.issue_qty?.toNumber());
    });

    it('US3-1·US3-2 출고 목록 lotId·awaitingShopfloorReceiptOnly — 분할 LOT 으로 받을 출고를 찾고, 받으면 빠진다', async () => {
      const { order, lines, workOrderId } = await releaseAndPick(100);
      const created = await issue(order, lines).expect(201);
      const issueId = created.body.goodsIssue.goodsIssueId as number;
      const line = created.body.lines[0] as { goodsIssueLineId: number; lotId: number };
      // 같은 분할 LOT 을 원천이 다른 출고(공급사 반품)로도 낸다 — 미입고 축에서 빠져야 한다.
      const receipt = await prisma.goods_receipt.create({
        data: {
          goods_receipt_no: `${PREFIX}-GR${++seq}`, receipt_type_code: 'MATERIAL', plant_id: ids.plant,
          warehouse_id: ids.wipWarehouse, receipt_datetime: new Date(OCCURRED_AT), status_code: 'POSTED',
        },
      });
      const returned = await request(app.getHttpServer())
        .post('/api/logistics/goods-issues')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: Number(receipt.goods_receipt_id),
          sourceWarehouseId: Number(ids.wipWarehouse), issuedAt: OCCURRED_AT, postImmediately: true, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
          lines: [{ itemId: Number(ids.item), lotId: line.lotId, issueQty: 1, uomId: Number(ids.uom), sourceLocationId: Number(ids.wipLocation) }],
        })
        .expect(201);
      // 분할 LOT 을 반품해도 분할하지 않는다 — 원천이 피킹 지시가 아니다(FR-017).
      expect(returned.body.lines[0]).toMatchObject({ lotId: line.lotId, splitFromLotId: null });

      const listed = async (query: string): Promise<number[]> => {
        const response = await request(app.getHttpServer()).get(`/api/logistics/goods-issues?${query}`).set('Cookie', cookie).expect(200);
        return (response.body.items as { goodsIssueId: number }[]).map((row) => row.goodsIssueId).sort((a, b) => a - b);
      };
      expect(await listed(`lotId=${String(line.lotId)}`)).toEqual([issueId, returned.body.goodsIssue.goodsIssueId].sort((a, b) => a - b));
      expect(await listed(`lotId=${String(line.lotId)}&awaitingShopfloorReceiptOnly=true`)).toEqual([issueId]);
      // 원래 LOT 은 이 출고 라인에 없다 — 분할 출고는 원래 LOT 축으로 잡히지 않는다.
      expect(await listed(`lotId=${String(ids.lot)}&awaitingShopfloorReceiptOnly=true`)).not.toContain(issueId);

      // 분할 LOT 출고의 생산창고 입고 — 라인 LOT 대조가 분할 LOT 으로 통과한다.
      await request(app.getHttpServer())
        .post('/api/logistics/shopfloor-receipts')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .set('X-Worker-No', `${PREFIX}-WK`)
        .send({
          goodsIssueId: issueId, workOrderId: Number(workOrderId), destinationLocationId: Number(ids.wipLocation),
          receivedAt: OCCURRED_AT, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
          lines: [{
            goodsIssueLineId: line.goodsIssueLineId, itemId: Number(ids.item), lotId: line.lotId, uomId: Number(ids.uom),
            issuedQty: 100, receivedQty: 100,
          }],
        })
        .expect(201);
      expect(await listed(`lotId=${String(line.lotId)}&awaitingShopfloorReceiptOnly=true`)).toEqual([]);
    });

    it('점검 29 입고 대기 목록 — destinationWarehouseId 로 도착 창고를 거르고 줄에 도착 창고·첫 품목·수·요청·W/O 번호를 싣는다', async () => {
      const { order, lines, requestId, workOrderId } = await releaseAndPick(100);
      const created = await issue(order, lines).expect(201);
      const issueId = created.body.goodsIssue.goodsIssueId as number;
      const listed = async (warehouseId: bigint) => (await request(app.getHttpServer()).get('/api/logistics/goods-issues')
        .query({ awaitingShopfloorReceiptOnly: true, destinationWarehouseId: Number(warehouseId), size: 200 })
        .set('Cookie', cookie).expect(200)).body.items as { goodsIssueId: number }[];

      expect((await listed(ids.materialWarehouse)).map((row) => row.goodsIssueId)).not.toContain(issueId);
      const row = (await listed(ids.wipWarehouse)).find((item) => item.goodsIssueId === issueId);
      const [requestRow, workOrderRow, wip, item] = await Promise.all([
        prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } }),
        prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } }),
        prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: ids.wipWarehouse } }),
        prisma.item.findUniqueOrThrow({ where: { item_id: ids.item } }),
      ]);
      expect(row).toMatchObject({
        destinationWarehouse: { warehouseId: Number(wip.warehouse_id), warehouseCode: wip.warehouse_code, warehouseName: wip.warehouse_name },
        leadItem: { itemId: Number(item.item_id), itemCode: item.item_code, itemName: item.item_name },
        itemCount: 1,
        lotCount: 1,
        issueRequestNo: requestRow.issue_request_no,
        workOrderNo: workOrderRow.work_order_no,
      });
      // 상세의 머리도 같은 칸을 싣는다.
      const detail = await request(app.getHttpServer()).get(`/api/logistics/goods-issues/${issueId}`).set('Cookie', cookie).expect(200);
      expect(detail.body.goodsIssue).toMatchObject({ destinationWarehouse: { warehouseId: Number(wip.warehouse_id) }, itemCount: 1, lotCount: 1 });
    });

    it('Q25 같은 LOT 을 두 위치에서 동시에 부분 출고해도 분할 번호가 겹치지 않고 둘 다 된다', async () => {
      const second = await prisma.location.create({
        data: { warehouse_id: ids.materialWarehouse, location_code: `${PREFIX}-M1-02`, location_name: 'M1-02', location_type_code: 'DEFAULT' },
      });
      const parentRow = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
      await prisma.inventory_balance.create({
        data: {
          legal_entity_id: parentRow.legal_entity_id, business_unit_id: parentRow.business_unit_id, plant_id: ids.plant,
          warehouse_id: ids.materialWarehouse, location_id: second.location_id, item_id: ids.item, lot_id: ids.lot,
          quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 1000, uom_id: ids.uom,
        },
      });
      const a = await releaseAndPick(100, 100);
      const b = await releaseAndPick(100, 0);
      // 둘째 지시는 둘째 위치에서 집은 것으로 바꾼다 — 출발 잔액 행이 달라 잔액 잠금으로는 줄을 서지 않는다.
      await prisma.picking_line.update({ where: { picking_line_id: b.lines[0] }, data: { location_id: second.location_id, picked_qty: 100 } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: ids.lot, location_id: second.location_id }, data: { picked_qty: 100 } });

      const [one, two] = await Promise.all([
        issue(a.order, a.lines, 100),
        issue(b.order, b.lines, 100, second.location_id),
      ]);
      expect([one.status, two.status]).toEqual([201, 201]);
      expect(one.body.lines[0].lotNo).toMatch(SPLIT_NO(100));
      expect(two.body.lines[0].lotNo).toMatch(SPLIT_NO(100));
      expect(one.body.lines[0].lotNo).not.toBe(two.body.lines[0].lotNo);
    });
  });

  describe('소포장 단위 분할', () => {
    /** 품목 마스터 소포장 30 = LOT 기본 크기 90 ÷ 패키징 3. */
    async function withItemPackage(run: () => Promise<void>): Promise<void> {
      await prisma.item.update({
        where: { item_id: ids.item },
        data: { default_production_lot_size: 90, default_lot_storage_uom_id: ids.uom, default_package_count: 3, default_package_uom_id: ids.uom },
      });
      try {
        await run();
      } finally {
        await prisma.item.update({
          where: { item_id: ids.item },
          data: { default_production_lot_size: null, default_lot_storage_uom_id: null, default_package_count: null, default_package_uom_id: null },
        });
      }
    }

    /** 원래 LOT 재고를 출발 위치 `qty` 하나로 두고(다른 위치 0 · picked 0) 실행한 뒤 되돌린다. */
    async function withParentStock(qty: number, run: () => Promise<void>): Promise<void> {
      const rows = await prisma.inventory_balance.findMany({ where: { lot_id: ids.lot } });
      for (const row of rows) {
        await prisma.inventory_balance.update({
          where: { inventory_balance_id: row.inventory_balance_id },
          data: { on_hand_qty: row.location_id === ids.materialLocation ? qty : 0, picked_qty: 0, reserved_qty: 0 },
        });
      }
      try {
        await run();
      } finally {
        for (const row of rows) {
          await prisma.inventory_balance.update({
            where: { inventory_balance_id: row.inventory_balance_id },
            data: { on_hand_qty: row.on_hand_qty, picked_qty: row.picked_qty, reserved_qty: row.reserved_qty },
          });
        }
      }
    }

    async function issuedPieces(goodsIssueId: number) {
      const rows = await prisma.goods_issue_line.findMany({
        where: { goods_issue_id: BigInt(goodsIssueId) },
        orderBy: { line_no: 'asc' },
        include: { lot: { select: { lot_no: true, parent_lot_id: true, package_count: true, qty_per_package: true } } },
      });
      return rows.map((row) => ({
        lineNo: row.line_no,
        pickingLineId: row.picking_line_id,
        qty: row.issue_qty.toNumber(),
        lotNo: row.lot.lot_no,
        parent: row.lot.parent_lot_id,
        packaging: row.lot.qty_per_package === null ? null : [row.lot.package_count, row.lot.qty_per_package.toNumber()],
        ledgerLine: row.inventory_transaction_line_id,
      }));
    }

    it('부분 출고 100 은 소포장 30 셋과 나머지 10 으로 나뉘고 출고 라인·원장도 조각마다 하나다', async () => {
      await withItemPackage(async () => {
        const { order, lines, requestId } = await releaseAndPick(100);
        const issuedBefore = (await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: requestId } })).issued_qty.toNumber();

        const created = await issue(order, lines, 100).expect(201);
        const goodsIssueId = created.body.goodsIssue.goodsIssueId as number;

        const pieces = await issuedPieces(goodsIssueId);
        expect(pieces.map((piece) => [piece.lineNo, piece.pickingLineId, piece.qty, piece.parent, piece.packaging])).toEqual([
          [1, lines[0], 30, ids.lot, [1, 30]],
          [2, lines[0], 30, ids.lot, [1, 30]],
          [3, lines[0], 30, ids.lot, [1, 30]],
          [4, lines[0], 10, ids.lot, [1, 10]],
        ]);
        expect(pieces[0].lotNo).toMatch(SPLIT_NO(30));
        expect(pieces[3].lotNo).toMatch(SPLIT_NO(10));
        expect(new Set(pieces.map((piece) => piece.ledgerLine)).size).toBe(4);
        // 조각 LOT 마다 자기 출고 라인을 원천·계보 사건으로 가리킨다.
        const lines4 = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: BigInt(goodsIssueId) }, orderBy: { line_no: 'asc' } });
        for (const issueLine of lines4) {
          const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: issueLine.lot_id } });
          expect(lot.source_id).toBe(issueLine.goods_issue_line_id);
          const relation = await prisma.lot_relation.findFirstOrThrow({ where: { target_lot_id: issueLine.lot_id } });
          expect(relation.source_event_id).toBe(issueLine.goods_issue_line_id);
        }
        const split = await prisma.inventory_transaction_line.count({
          where: { inventory_transaction: { source_document_type_code: 'GOODS_ISSUE_SPLIT', source_document_id: BigInt(goodsIssueId) } },
        });
        expect(split).toBe(8);
        // 응답도 조각마다 한 줄이고, 기출고는 출고 수량 그대로 한 번 오른다.
        expect(created.body.lines).toHaveLength(4);
        const issuedAfter = (await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: requestId } })).issued_qty.toNumber();
        expect(issuedAfter - issuedBefore).toBe(100);
      });
    });

    it('전량 출고도 소포장으로 나눈다 — 원래 LOT 은 재고 0 이 된다', async () => {
      await withItemPackage(() => withParentStock(100, async () => {
        // 앞 시험이 창고로 돌려놓은 분할 LOT 도 배정에 잡힐 수 있다 — 원래 LOT 줄만 낸다.
        const { order, lines } = await releaseAndPick(100);
        const created = await issue(order, [lines[0]], 100).expect(201);

        const pieces = await issuedPieces(created.body.goodsIssue.goodsIssueId);
        expect(pieces.map((piece) => piece.qty)).toEqual([30, 30, 30, 10]);
        expect(Object.values(await lotStock(ids.lot)).every((onHand) => onHand === 0)).toBe(true);
      }));
    });

    it('LOT 전체가 소포장 하나 이하인 전량 출고는 나누지 않는다', async () => {
      await withItemPackage(() => withParentStock(30, async () => {
        const { order, lines } = await releaseAndPick(100, 30);
        const created = await issue(order, [lines[0]], 30).expect(201);

        expect(created.body.lines).toHaveLength(1);
        expect(created.body.lines[0]).toMatchObject({ lotId: Number(ids.lot), splitFromLotId: null });
      }));
    });

    it('소포장 조각이 상한 2,000 이면 된다 — LOT 하나가 봉지 800개인 품목이 막히던 자리', async () => {
      // 소포장 10 = LOT 기본 크기 100 ÷ 패키징 10 → 20000 은 2,000 조각.
      await prisma.item.update({
        where: { item_id: ids.item },
        data: { default_production_lot_size: 100, default_lot_storage_uom_id: ids.uom, default_package_count: 10, default_package_uom_id: ids.uom },
      });
      try {
        await withParentStock(20000, async () => {
          const { order, lines } = await releaseAndPick(100, 0);
          await widenLine(lines[0], 20000, true);
          const created = await issue(order, [lines[0]], 20000).expect(201);
          expect(created.body.lines).toHaveLength(2000);
        });
      } finally {
        await prisma.item.update({
          where: { item_id: ids.item },
          data: { default_production_lot_size: null, default_lot_storage_uom_id: null, default_package_count: null, default_package_uom_id: null },
        });
      }
    });

    it('출고 등록·전기가 5초를 넘겨도 201 — 출고는 커밋됐는데 응답만 500 이 되지 않고, 같은 키 재전송은 같은 출고를 돌려준다', async () => {
      const { order, lines } = await releaseAndPick(100);
      const key = randomUUID();
      await withSlowGoodsIssue(prisma, 6, async () => {
        const created = await issue(order, [lines[0]], 100).set('Idempotency-Key', key).expect(201);
        const replayed = await issue(order, [lines[0]], 100).set('Idempotency-Key', key).expect(201);
        expect(replayed.body.goodsIssue.goodsIssueId).toBe(created.body.goodsIssue.goodsIssueId);
      });
    });

    it('소포장 조각이 상한을 넘으면 400 — 출고를 시작하지 않는다', async () => {
      // 소포장 10 = LOT 기본 크기 100 ÷ 패키징 10 → 20010 은 2,001 조각.
      await prisma.item.update({
        where: { item_id: ids.item },
        data: { default_production_lot_size: 100, default_lot_storage_uom_id: ids.uom, default_package_count: 10, default_package_uom_id: ids.uom },
      });
      try {
        await withParentStock(20010, async () => {
          const { order, lines } = await releaseAndPick(100, 0);
          await widenLine(lines[0], 20010, true);
          const before = await splitLedgerCount();
          const rejected = await issue(order, [lines[0]], 20010).expect(400);
          expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].issueQty', code: 'RANGE' });
          expect(await splitLedgerCount()).toBe(before);
        });
      } finally {
        await prisma.item.update({
          where: { item_id: ids.item },
          data: { default_production_lot_size: null, default_lot_storage_uom_id: null, default_package_count: null, default_package_uom_id: null },
        });
      }
    });

    it('LOT 에 적힌 봉지가 마스터와 다르면 LOT 봉지를 따른다', async () => {
      const before = await prisma.lot.findUniqueOrThrow({ where: { lot_id: ids.lot } });
      await prisma.lot.update({ where: { lot_id: ids.lot }, data: { package_uom_id: ids.uom, package_count: 100, qty_per_package: 50 } });
      try {
        await withItemPackage(async () => {
          const { order, lines } = await releaseAndPick(100, 70);
          const created = await issue(order, lines, 70).expect(201);

          const pieces = await issuedPieces(created.body.goodsIssue.goodsIssueId);
          expect(pieces.map((piece) => [piece.qty, piece.packaging])).toEqual([[50, [1, 50]], [20, [1, 20]]]);
        });
      } finally {
        await prisma.lot.update({
          where: { lot_id: ids.lot },
          data: { package_uom_id: before.package_uom_id, package_count: before.package_count, qty_per_package: before.qty_per_package },
        });
      }
    });
  });

  describe('피킹 때 나눈 봉지 출고 (사용자 결정 2026-12-21)', () => {
    /** 피킹 때 봉지로 나눈 것을 흉내 낸다 — 코어 분할로 봉지 LOT 을 만들고, 상자 행의 보유·집힘을 봉지 행으로 옮긴다. */
    async function pickBags(pickingLineId: bigint, sizes: number[]): Promise<bigint[]> {
      const box = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
      const total = sizes.reduce((sum, size) => sum + size, 0);
      return prisma.$transaction(async (tx) => {
        const bags: bigint[] = [];
        for (const size of sizes) {
          const bag = await splitLotWithin(tx, {
            parentLotId: ids.lot, qty: new Prisma.Decimal(size), sourceTypeCode: PICKING_SPLIT_SOURCE, sourceId: pickingLineId,
            sourceEventTypeCode: 'PICKING_LINE', sourceEventId: pickingLineId, occurredAt: new Date(OCCURRED_AT), createdBy: null,
          });
          await tx.inventory_balance.create({
            data: {
              legal_entity_id: box.legal_entity_id, business_unit_id: box.business_unit_id, plant_id: box.plant_id, warehouse_id: box.warehouse_id,
              location_id: box.location_id, item_id: box.item_id, lot_id: bag.lotId, quality_status_code: box.quality_status_code,
              inventory_status_code: box.inventory_status_code, ownership_type_code: box.ownership_type_code, uom_id: box.uom_id,
              on_hand_qty: size, picked_qty: size,
            },
          });
          bags.push(bag.lotId);
        }
        await tx.inventory_balance.update({
          where: { inventory_balance_id: box.inventory_balance_id },
          data: { on_hand_qty: { decrement: total }, picked_qty: { decrement: total } },
        });
        return bags;
      });
    }

    function issueLotsBody(orderId: bigint, lines: { pickingLineId: bigint; lotId: bigint; qty: number }[]): object {
      return {
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: Number(orderId),
        sourceWarehouseId: Number(ids.materialWarehouse), issuedAt: OCCURRED_AT, postImmediately: true,
        businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
        lines: lines.map((line) => ({
          pickingLineId: Number(line.pickingLineId), itemId: Number(ids.item), lotId: Number(line.lotId),
          issueQty: line.qty, uomId: Number(ids.uom), sourceLocationId: Number(ids.materialLocation),
        })),
      };
    }

    function issueLots(orderId: bigint, lines: { pickingLineId: bigint; lotId: bigint; qty: number }[]): request.Test {
      return request(app.getHttpServer())
        .post('/api/logistics/goods-issues')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send(issueLotsBody(orderId, lines));
    }

    async function bagAtSource(lotId: bigint): Promise<{ onHand: number; picked: number }> {
      const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lotId, location_id: ids.materialLocation } });
      return { onHand: row.on_hand_qty.toNumber(), picked: row.picked_qty.toNumber() };
    }

    it('스캔한 봉지만 낸다 — 셋 중 둘을 내면 둘만 나가고 하나는 집힌 채 남는다', async () => {
      const { order, lines: [line], requestId } = await releaseAndPick(90);
      const [first, second, third] = await pickBags(line, [30, 30, 30]);

      const created = await issueLots(order, [first, second].map((lotId) => ({ pickingLineId: line, lotId, qty: 30 }))).expect(201);

      expect(created.body.lines.map((l: { lotId: number; splitFromLotId: number | null; issueQty: number }) => [l.lotId, l.splitFromLotId, l.issueQty]))
        .toEqual([[Number(first), Number(ids.lot), 30], [Number(second), Number(ids.lot), 30]]);
      // 봉지는 다시 나누지 않는다 — 봉지의 자식 LOT 이 없다.
      expect(await prisma.lot.count({ where: { parent_lot_id: { in: [first, second] } } })).toBe(0);
      // 출고 줄마다 자기 봉지를 낸 원장 줄을 가리킨다 — 줄 여럿을 한 문장으로 실어도 짝이 어긋나지 않는다.
      const written = await prisma.goods_issue_line.findMany({
        where: { goods_issue_id: BigInt(created.body.goodsIssue.goodsIssueId) }, orderBy: { line_no: 'asc' }, include: { inventory_transaction_line: true },
      });
      expect(written.map((row) => row.inventory_transaction_line?.lot_id)).toEqual([first, second]);
      expect(await bagAtSource(first)).toEqual({ onHand: 0, picked: 0 });
      expect(await bagAtSource(third)).toEqual({ onHand: 30, picked: 30 });
      expect((await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: requestId } })).issued_qty.toNumber()).toBe(60);

      // 다음 번에 남은 봉지를 낸다 — 여러 번에 나눠 나간다.
      await issueLots(order, [{ pickingLineId: line, lotId: third, qty: 30 }]).expect(201);
      expect(await bagAtSource(third)).toEqual({ onHand: 0, picked: 0 });
    });

    it('다른 피킹 라인의 봉지를 내면 400', async () => {
      const mine = await releaseAndPick(30);
      const other = await releaseAndPick(30);
      const [bag] = await pickBags(other.lines[0], [30]);

      const res = await issueLots(mine.order, [{ pickingLineId: mine.lines[0], lotId: bag, qty: 30 }]).expect(400);

      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'INVALID' })]);
      expect(await bagAtSource(bag)).toEqual({ onHand: 30, picked: 30 });
    });

    it('봉지를 일부만 내면 400', async () => {
      const { order, lines: [line] } = await releaseAndPick(30);
      const [bag] = await pickBags(line, [30]);

      const res = await issueLots(order, [{ pickingLineId: line, lotId: bag, qty: 20 }]).expect(400);

      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].issueQty', code: 'RANGE' })]);
      expect(await prisma.lot.count({ where: { parent_lot_id: bag } })).toBe(0);
    });

    it('봉지가 있는 라인을 상자 LOT 으로 봉지 몫까지 내면 400 — 봉지 밖에서 집힌 양은 상자 LOT 으로 낸다', async () => {
      const { order, lines: [line] } = await releaseAndPick(100);
      await pickBags(line, [30, 30, 30]);

      const res = await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 40 }]).expect(400);
      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'INVALID' })]);

      await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 10 }]).expect(201);
    });

    it('출고 취소의 원천 복원 — 봉지는 새 피킹 라인으로 돌아오고, 그 라인에 연결된다', async () => {
      const { order, lines: [line] } = await releaseAndPick(90);
      const [first, second, third] = await pickBags(line, [30, 30, 30]);
      const created = await issueLots(order, [first, second].map((lotId) => ({ pickingLineId: line, lotId, qty: 30 }))).expect(201);
      const before = await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: line } });
      const user = await prisma.app_user.findUniqueOrThrow({ where: { login_id: LOGIN_ID } });

      await prisma.$transaction(async (tx) => {
        const issueId = BigInt(created.body.goodsIssue.goodsIssueId);
        await lockCancelledIssuePicking(tx, issueId);
        await restoreCancelledIssue(tx, issueId, Number(user.app_user_id));
      });

      const after = await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: line } });
      expect([after.planned_qty.toNumber(), after.picked_qty.toNumber()]).toEqual([before.planned_qty.toNumber() - 60, before.picked_qty.toNumber() - 60]);
      const back = await prisma.picking_line.findMany({ where: { picking_order_id: order, lot_id: { in: [first, second] } }, orderBy: { lot_id: 'asc' } });
      expect(back.map((row) => [row.lot_id, row.planned_qty.toNumber(), row.picked_qty.toNumber()])).toEqual([[first, 30, 0], [second, 30, 0]]);
      const owners = await prisma.lot.findMany({ where: { lot_id: { in: [first, second, third] } }, orderBy: { lot_id: 'asc' }, select: { source_id: true } });
      expect(owners.map((row) => row.source_id)).toEqual([back[0].picking_line_id, back[1].picking_line_id, line]);
    });

    async function detailLine(orderId: bigint): Promise<{ pickedLots: { lotId: number; qty: number; issuedQty: number; splitFromLot: { lotId: number } | null; locationCode: string }[]; lotRemainingQty: number }> {
      const res = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${String(orderId)}`).set('Cookie', cookie).expect(200);
      return res.body.lines[0];
    }

    it('피킹 지시 상세의 pickedLots — 소포장 셋 중 하나를 내면 그 줄만 출고한 양이 차고, 선반에 남은 양은 보유 − 집힘이다', async () => {
      const { order, lines: [line] } = await releaseAndPick(100);
      const [first, second, third] = await pickBags(line, [30, 30, 30]);
      await issueLots(order, [{ pickingLineId: line, lotId: second, qty: 30 }]).expect(201);

      const detail = await detailLine(order);

      const picked = (await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: line } })).picked_qty.toNumber();
      expect(detail.pickedLots.map((lot) => [lot.lotId, lot.qty, lot.issuedQty, lot.splitFromLot?.lotId ?? null])).toEqual([
        ...(picked > 90 ? [[Number(ids.lot), picked - 90, 0, null]] : []),
        [Number(first), 30, 0, Number(ids.lot)], [Number(second), 30, 30, Number(ids.lot)], [Number(third), 30, 0, Number(ids.lot)],
      ]);
      expect(detail.pickedLots[0].locationCode).toBe(`${PREFIX}-M1-01`);
      const box = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
      expect(detail.lotRemainingQty).toBe(box.on_hand_qty.toNumber() - box.picked_qty.toNumber());
    });

    /** 출고 대기 목록에서 이 지시서의 대기 LOT 수 — 목록에 없으면 null. 상세가 세는 수와 같아야 한다. */
    async function waitingLots(orderId: bigint, query: Record<string, string>): Promise<number | null> {
      const res = await request(app.getHttpServer()).get('/api/logistics/picking-orders').query({ size: 200, ...query }).set('Cookie', cookie).expect(200);
      const row = (res.body.items as { pickingOrderId: number; waitingLotCount: number }[]).find((item) => item.pickingOrderId === Number(orderId));
      if (row === undefined) return null;
      const lots = (await detailLine(orderId)).pickedLots;
      expect(row.waitingLotCount).toBe(lots.filter((lot) => lot.qty > lot.issuedQty).length);
      return row.waitingLotCount;
    }
    const lotNoOf = async (lotId: bigint): Promise<string> => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).lot_no;

    it('되돌린(폐번) 소포장은 pickedLots 에 없다', async () => {
      const { order, lines: [line] } = await releaseAndPick(100);
      const [kept, undone] = await pickBags(line, [30, 30]);
      // 소포장 빼기(⑤)가 할 일을 흉내 낸다 — 소포장 재고를 상자로 되돌리고, 라인 집힘을 줄이고, 소포장을 폐번한다.
      await prisma.inventory_balance.updateMany({ where: { lot_id: undone }, data: { on_hand_qty: 0, picked_qty: 0 } });
      await prisma.inventory_balance.updateMany({ where: { lot_id: ids.lot, location_id: ids.materialLocation }, data: { on_hand_qty: { increment: 30 } } });
      await prisma.picking_line.update({ where: { picking_line_id: line }, data: { picked_qty: { decrement: 30 } } });
      await prisma.lot.update({ where: { lot_id: undone }, data: { lifecycle_status_code: 'VOIDED' } });

      const lotIds = (await detailLine(order)).pickedLots.map((lot) => lot.lotId);

      expect(lotIds).toContain(Number(kept));
      expect(lotIds).not.toContain(Number(undone));
    });

    describe('피킹 확인 때 소포장으로 나눈다 (⑥ · 사용자 결정 2026-12-21 · R1)', () => {
      /** 원래 LOT(5000)에 소포장 크기 `size` 를 적고 출발 위치 재고를 `stock` 하나로 둔 채 실행한 뒤 되돌린다 — `size` 는 5000 을 나눠야 한다(ck_lot_package). */
      async function withLotBag(size: number, stock: number, run: () => Promise<void>): Promise<void> {
        const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: ids.lot } });
        const rows = await prisma.inventory_balance.findMany({ where: { lot_id: ids.lot } });
        await prisma.lot.update({
          where: { lot_id: ids.lot },
          data: { qty_per_package: size, package_uom_id: ids.uom, package_count: Math.round(lot.initial_qty.toNumber() / size) },
        });
        for (const row of rows) {
          await prisma.inventory_balance.update({
            where: { inventory_balance_id: row.inventory_balance_id },
            data: { on_hand_qty: row.location_id === ids.materialLocation ? stock : 0, picked_qty: 0, reserved_qty: 0 },
          });
        }
        try {
          await run();
        } finally {
          await prisma.lot.update({
            where: { lot_id: ids.lot },
            data: { qty_per_package: lot.qty_per_package, package_uom_id: lot.package_uom_id, package_count: lot.package_count },
          });
          for (const row of rows) {
            await prisma.inventory_balance.update({
              where: { inventory_balance_id: row.inventory_balance_id },
              data: { on_hand_qty: row.on_hand_qty, picked_qty: row.picked_qty, reserved_qty: row.reserved_qty },
            });
          }
        }
      }

      async function withCart(cartLoadQty: number, run: () => Promise<void>): Promise<void> {
        await prisma.item.update({ where: { item_id: ids.item }, data: { cart_load_qty: cartLoadQty } });
        try {
          await run();
        } finally {
          await prisma.item.update({ where: { item_id: ids.item }, data: { cart_load_qty: null } });
        }
      }

      function pickLine(orderId: bigint, lineId: bigint, pickedQty: number): request.Test {
        return request(app.getHttpServer())
          .post(`/api/logistics/picking-orders/${String(orderId)}/lines/${String(lineId)}:pick`)
          .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
          .send({ pickedQty, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT });
      }

      type PickedLot = { lotId: number; qty: number; splitFromLot: { lotId: number } | null };
      const shape = (lots: PickedLot[]) => lots.map((lot) => [lot.qty, lot.splitFromLot?.lotId ?? null]);
      const bagsOf = (lineId: bigint) => prisma.lot.findMany({ where: { source_type_code: PICKING_SPLIT_SOURCE, source_id: lineId }, orderBy: { lot_id: 'asc' } });

      it('소포장 25 · 60 을 집으면 25·25·10 소포장 셋이 생기고, 줄 LOT 은 원래 LOT 그대로다', async () => withLotBag(25, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);

        const res = await pickLine(order, line, 60).expect(200);

        expect(res.body).toMatchObject({ lotId: Number(ids.lot), pickedQty: 60, lotRemainingQty: 40 });
        expect(shape(res.body.pickedLots)).toEqual([[25, Number(ids.lot)], [25, Number(ids.lot)], [10, Number(ids.lot)]]);
        const bags = await bagsOf(line);
        expect(bags.map((bag) => [bag.package_count, bag.qty_per_package?.toNumber()])).toEqual([[1, 25], [1, 25], [1, 10]]);
        for (const bag of bags) expect(await bagAtSource(bag.lot_id)).toEqual({ onHand: bag.initial_qty.toNumber(), picked: bag.initial_qty.toNumber() });
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: 40, picked: 0 });
        expect(await prisma.inventory_transaction.count({
          where: { transaction_type_code: 'LOT_SPLIT', source_document_type_code: 'PICKING_LINE', source_document_id: line },
        })).toBe(1);
      }));

      it('출고 대기 — 나눈 LOT 을 내거나 빼면 대기 LOT 수가 줄고, LOT 번호로는 아직 안 낸 LOT 만 찾는다', async () => withLotBag(25, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await pickLine(order, line, 75).expect(200);
        const [first, second, third] = await bagsOf(line);
        expect(await waitingLots(order, { issueWaiting: 'true' })).toBe(3);
        // 집은 것을 모두 나눈 원래 LOT 은 이 지시서의 출고 대기가 아니다.
        expect(await waitingLots(order, { waitingLotNo: await lotNoOf(ids.lot) })).toBeNull();

        await issueLots(order, [{ pickingLineId: line, lotId: second.lot_id, qty: 25 }]).expect(201);
        expect(await waitingLots(order, { waitingLotNo: first.lot_no })).toBe(2);
        expect(await waitingLots(order, { waitingLotNo: second.lot_no })).toBeNull();

        await request(app.getHttpServer()).post(`/api/logistics/picking-orders/${String(order)}/lines/${String(line)}:unpick-lots`)
          .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
          .send({ lotIds: [Number(third.lot_id)], businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }).expect(200);
        expect(await waitingLots(order, { waitingLotNo: third.lot_no })).toBeNull();
        expect(await waitingLots(order, {})).toBe(1);

        await issueLots(order, [{ pickingLineId: line, lotId: first.lot_id, qty: 25 }]).expect(201);
        expect(await waitingLots(order, { issueWaiting: 'true' })).toBeNull();
      }));

      it('출고 대기 — 나누지 않고 집은 LOT 은 출고 때 나눠 일부만 내도 남은 양이 있는 동안 원래 번호로 찾는다', async () => withLotBag(100, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await pickLine(order, line, 100).expect(200);
        const box = await lotNoOf(ids.lot);

        await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 40 }]).expect(201);
        expect(await waitingLots(order, { issueWaiting: 'true', waitingLotNo: box })).toBe(1);

        await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 60 }]).expect(201);
        expect(await waitingLots(order, { waitingLotNo: box })).toBeNull();
      }));

      it('더 집으면 늘어난 양만 더 나눈다 — 60 에서 80 으로 늘리면 20 하나가 더 생긴다', async () => withLotBag(25, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await pickLine(order, line, 60).expect(200);

        const res = await pickLine(order, line, 80).expect(200);

        expect(shape(res.body.pickedLots).map(([qty]) => qty)).toEqual([25, 25, 10, 20]);
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: 20, picked: 0 });
      }));

      it('LOT 전체가 소포장 하나 이하인데 다 집으면 나누지 않는다 — 20 짜리를 20 집으면 그 LOT 그대로', async () => withLotBag(25, 20, async () => {
        const { order, lines: [line] } = await releaseAndPick(20, 0);

        const res = await pickLine(order, line, 20).expect(200);

        expect(shape(res.body.pickedLots)).toEqual([[20, null]]);
        expect(await bagsOf(line)).toHaveLength(0);
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: 20, picked: 20 });
      }));

      it('소포장이 10 보다 작아도 소포장마다 나눈다', async () => withLotBag(5, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        const res = await pickLine(order, line, 12).expect(200);
        expect(shape(res.body.pickedLots).map(([qty]) => qty)).toEqual([5, 5, 2]);
      }));

      it('대차로 나르는 품목은 소포장이 있어도 대차마다 나눈다 — 나머지도 새 번호 하나이고 소포장 정보는 없다', async () => withLotBag(25, 100, async () => withCart(24, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        const res = await pickLine(order, line, 50).expect(200);
        expect(shape(res.body.pickedLots)).toEqual([[24, Number(ids.lot)], [24, Number(ids.lot)], [2, Number(ids.lot)]]);
        expect((await bagsOf(line)).map((lot) => lot.qty_per_package)).toEqual([null, null, null]);
      })));

      it('대차 한 대보다 작은 LOT 을 다 집으면 원래 번호를 쓰고, 일부만 집으면 새 번호를 준다', async () => withLotBag(5, 20, async () => withCart(24, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        const some = await pickLine(order, line, 12).expect(200);
        expect(shape(some.body.pickedLots)).toEqual([[12, Number(ids.lot)]]);
        // 남은 8 을 다 집으면 원래 LOT 에 남은 것 전부라 나누지 않는다.
        const all = await pickLine(order, line, 20).expect(200);
        expect(shape(all.body.pickedLots)).toEqual([[8, null], [12, Number(ids.lot)]]);
      })));

      it('대차도 소포장도 없으면(소포장 크기 1 포함) 집은 양 전체가 새 번호 하나이고, 그 번호로 통째로만 낸다', async () => withLotBag(1, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        const res = await pickLine(order, line, 60).expect(200);
        expect(shape(res.body.pickedLots)).toEqual([[60, Number(ids.lot)]]);

        const [piece] = await bagsOf(line);
        const partial = await issueLots(order, [{ pickingLineId: line, lotId: piece.lot_id, qty: 40 }]).expect(400);
        expect(partial.body.errors[0].message).toBe('피킹할 때 나눈 LOT 은 통째로만 출고할 수 있습니다. 출고 수량을 LOT 수량(60)과 같게 하세요.');
        await issueLots(order, [{ pickingLineId: line, lotId: piece.lot_id, qty: 60 }]).expect(201);
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: 40, picked: 0 });
      }));

      it('대차도 소포장도 없는 LOT 을 모두 집으면 원래 번호 그대로다', async () => withLotBag(1, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        const res = await pickLine(order, line, 100).expect(200);
        expect(shape(res.body.pickedLots)).toEqual([[100, null]]);
      }));

      describe('선반 재고가 모자라면 남은 양과 원인 하나를 알려 준다 (사용자 결정 2026-12-21)', () => {
        let seq = 0;
        /** 다른 시험이 남긴 집힘과 섞이지 않게 새 LOT 을 만든다 — `rows` 는 [위치, 보유, 보류, 재고 상태]. */
        async function freshLot(rows: [bigint, number, number?, string?][], bag?: number): Promise<{ lotId: bigint; lotNo: string }> {
          const box = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
          const base = await prisma.lot.findUniqueOrThrow({ where: { lot_id: ids.lot } });
          seq += 1;
          const lotNo = `${PREFIX}-SH${String(seq)}|100|260731|SUP|0001`;
          const lot = await prisma.lot.create({
            data: {
              lot_no: lotNo, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: base.plant_id, initial_qty: 100, uom_id: ids.uom,
              source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE', expiry_date: base.expiry_date,
              ...(bag === undefined ? {} : { package_uom_id: ids.uom, package_count: 100 / bag, qty_per_package: bag }),
            },
          });
          for (const [locationId, onHandQty, blocked, status] of rows) {
            await prisma.inventory_balance.create({
              data: {
                legal_entity_id: box.legal_entity_id, business_unit_id: box.business_unit_id, plant_id: box.plant_id, warehouse_id: box.warehouse_id,
                location_id: locationId, item_id: box.item_id, lot_id: lot.lot_id, quality_status_code: box.quality_status_code,
                inventory_status_code: status ?? box.inventory_status_code, ownership_type_code: box.ownership_type_code, uom_id: box.uom_id,
                on_hand_qty: onHandQty, blocked_qty: blocked ?? 0,
              },
            });
          }
          return { lotId: lot.lot_id, lotNo };
        }

        async function secondShelf(): Promise<bigint> {
          const code = `${PREFIX}-M1-02`;
          const found = await prisma.location.findFirst({ where: { location_code: code } });
          return (found ?? await prisma.location.create({
            data: { warehouse_id: ids.materialWarehouse, location_code: code, location_name: 'M1-02', location_type_code: 'DEFAULT' },
          })).location_id;
        }

        /** 피킹 줄의 LOT 을 `lotId` 로 바꾼 지시 — 아직 아무것도 집지 않았다. */
        async function orderOn(lotId: bigint, qty: number): Promise<{ order: bigint; line: bigint; orderNo: string }> {
          const { order, lines: [line] } = await releaseAndPick(qty, 0);
          await prisma.picking_line.update({ where: { picking_line_id: line }, data: { lot_id: lotId } });
          return { order, line, orderNo: (await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } })).picking_order_no };
        }

        const uomCode = async () => (await prisma.uom.findUniqueOrThrow({ where: { uom_id: ids.uom } })).uom_code;

        it('다른 피킹 지시가 먼저 집어 갔으면 그 지시 번호를 알려 준다 — 베트남어 단말에는 베트남어로', async () => {
          const u = await uomCode();
          const { lotId, lotNo } = await freshLot([[ids.materialLocation, 100]], 25);
          const first = await orderOn(lotId, 75);
          const second = await orderOn(lotId, 75);
          await pickLine(first.order, first.line, 75).expect(200);

          const ko = await pickLine(second.order, second.line, 75).expect(400);
          const vi = await pickLine(second.order, second.line, 75).set('Accept-Language', 'vi').expect(400);

          expect(ko.body.errors).toEqual([expect.objectContaining({
            field: 'pickedQty', code: 'NEGATIVE_BALANCE',
            message: `선반 재고가 모자랍니다. ${PREFIX}-M1-01 위치의 LOT ${lotNo}에서 75${u}만큼 집으려 했지만 남은 양은 25${u}입니다. 다른 피킹 지시(${first.orderNo})가 먼저 집어 갔습니다.`,
          })]);
          expect(vi.body.errors[0].message).toBe(
            `Tồn kho trên kệ không đủ. Định lấy 75${u} từ LOT ${lotNo} ở vị trí ${PREFIX}-M1-01 nhưng chỉ còn 25${u}. Lệnh lấy hàng khác (${first.orderNo}) đã lấy trước.`,
          );
          expect(await bagsOf(second.line)).toHaveLength(0);
          expect((await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: second.line } })).picked_qty.toNumber()).toBe(0);
        });

        it.each([
          ['보류가 걸려 있다', 'hold', '50', '보류가 걸린 양(50{u})은 집을 수 없습니다.'],
          ['같은 LOT 이 다른 선반에 있다', 'elsewhere', '40', `이 LOT은 ${PREFIX}-M1-02 위치에도 있습니다. 그 위치를 확인하세요.`],
          ['묶인 양 없이 전산 재고가 적다', 'short', '40', '다른 피킹이나 보류로 묶인 양은 없습니다. 실물이 더 있으면 재고 조정을 요청하세요.'],
        ])('%s', async (_, kind, left, cause) => {
          const u = await uomCode();
          const rows: [bigint, number, number?][] = kind === 'hold' ? [[ids.materialLocation, 100, 50]]
            : kind === 'elsewhere' ? [[ids.materialLocation, 40], [await secondShelf(), 100]] : [[ids.materialLocation, 40]];
          const { lotId, lotNo } = await freshLot(rows);
          const { order, line } = await orderOn(lotId, 60);

          const res = await pickLine(order, line, 60).expect(400);

          expect(res.body.errors[0].message).toBe(
            `선반 재고가 모자랍니다. ${PREFIX}-M1-01 위치의 LOT ${lotNo}에서 60${u}만큼 집으려 했지만 남은 양은 ${left}${u}입니다. ${cause.replace('{u}', u)}`,
          );
        });

        it('⭐ 오는 중(이동 중)인 양은 남은 양에도 다른 위치 안내에도 넣지 않는다(A5d-3)', async () => {
          const u = await uomCode();
          const { lotId, lotNo } = await freshLot([[ids.materialLocation, 40], [ids.materialLocation, 30, 0, 'IN_TRANSIT'], [await secondShelf(), 100, 0, 'IN_TRANSIT']]);
          const { order, line } = await orderOn(lotId, 60);

          const res = await pickLine(order, line, 60).expect(400);

          expect(res.body.errors[0].message).toBe(
            `선반 재고가 모자랍니다. ${PREFIX}-M1-01 위치의 LOT ${lotNo}에서 60${u}만큼 집으려 했지만 남은 양은 40${u}입니다. 다른 피킹이나 보류로 묶인 양은 없습니다. 실물이 더 있으면 재고 조정을 요청하세요.`,
          );
        });

        it('그 선반에 재고가 없으면 없다고 알린다', async () => {
          const { lotId, lotNo } = await freshLot([]);
          const { order, line } = await orderOn(lotId, 60);

          const res = await pickLine(order, line, 60).expect(400);

          expect(res.body.errors[0].message).toBe(
            `${PREFIX}-M1-01 위치에 LOT ${lotNo} 재고가 없습니다. 이미 출고했거나 다른 위치로 옮겼는지 확인하세요.`,
          );
        });
      });

      it('한 번에 소포장 2,000개를 넘게 나누면 400 — 소포장 10 으로 20010 을 집으면 2,001 개', async () => withLotBag(10, 21000, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await widenLine(line, 20010, false);

        const res = await pickLine(order, line, 20010).expect(400);

        expect(res.body.errors).toEqual([expect.objectContaining({
          field: 'pickedQty', code: 'RANGE', message: '10씩 나누면 2,000개가 넘습니다. 한 번에 집는 양을 줄여서 여러 번에 집으세요.',
        })]);
        expect(await bagsOf(line)).toHaveLength(0);
      }));

      it('집은 봉지 2,000개를 한 번에 뺀다 — 한 번에 집을 수 있는 만큼은 한 번에 되돌린다', async () => withLotBag(10, 20000, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await widenLine(line, 20000, false);
        await pickLine(order, line, 20000).expect(200);
        const bags = (await bagsOf(line)).map((bag) => bag.lot_id);
        expect(bags).toHaveLength(2000);

        await request(app.getHttpServer()).post(`/api/logistics/picking-orders/${String(order)}/lines/${String(line)}:unpick-lots`)
          .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
          .send({ lotIds: bags.map(Number), businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT }).expect(200);

        expect((await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: line } })).picked_qty.toNumber()).toBe(0);
        expect((await bagsOf(line)).every((bag) => bag.lifecycle_status_code === 'VOIDED')).toBe(true);
      }));

      it('봉지 1,200개를 한 번에 집고 · 내고 · 받는다 — 옛 상한 500개와 기본 본문 한도(100kb)를 넘는 크기', async () => withLotBag(10, 12000, async () => {
        const { order, lines: [line], workOrderId } = await releaseAndPick(100, 0);
        await widenLine(line, 12000, false);

        await pickLine(order, line, 12000).expect(200);
        const bags = (await bagsOf(line)).map((bag) => ({ pickingLineId: line, lotId: bag.lot_id, qty: 10 }));
        expect(bags).toHaveLength(1200);

        expect(Buffer.byteLength(JSON.stringify(issueLotsBody(order, bags)))).toBeGreaterThan(100 * 1024);
        const posted = await issueLots(order, bags).expect(201);
        expect(posted.body.lines).toHaveLength(1200);

        const receipt = {
          goodsIssueId: posted.body.goodsIssue.goodsIssueId as number, workOrderId: Number(workOrderId), destinationLocationId: Number(ids.wipLocation),
          receivedAt: OCCURRED_AT, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT,
          lines: (posted.body.lines as { goodsIssueLineId: number; lotId: number }[]).map((row) => ({
            goodsIssueLineId: row.goodsIssueLineId, itemId: Number(ids.item), lotId: row.lotId, uomId: Number(ids.uom), issuedQty: 10, receivedQty: 10,
          })),
        };
        expect(Buffer.byteLength(JSON.stringify(receipt))).toBeGreaterThan(100 * 1024);
        const received = await request(app.getHttpServer()).post('/api/logistics/shopfloor-receipts')
          .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`).send(receipt).expect(201);
        expect(received.body.lines).toHaveLength(1200);
      }));

      it('피킹한 소포장 셋 중 둘을 먼저 내고 하나를 다음에 내면 줄이 다 나간다', async () => withLotBag(25, 100, async () => {
        const { order, lines: [line], requestId } = await releaseAndPick(75, 0);
        await pickLine(order, line, 75).expect(200);
        const [first, second, third] = (await bagsOf(line)).map((bag) => bag.lot_id);

        await issueLots(order, [first, second].map((lotId) => ({ pickingLineId: line, lotId, qty: 25 }))).expect(201);
        await issueLots(order, [{ pickingLineId: line, lotId: third, qty: 25 }]).expect(201);

        for (const bag of [first, second, third]) expect(await bagAtSource(bag)).toEqual({ onHand: 0, picked: 0 });
        expect((await prisma.material_issue_request_line.findFirstOrThrow({ where: { material_issue_request_id: requestId } })).issued_qty.toNumber()).toBe(75);
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: 25, picked: 0 });
      }));

      it('나눈 소포장은 라벨 목록에 피킹 지시·위치와 함께 바로 뜬다', async () => withLotBag(25, 100, async () => {
        const { order, lines: [line] } = await releaseAndPick(100, 0);
        await pickLine(order, line, 50).expect(200);
        const bags = (await bagsOf(line)).map((bag) => Number(bag.lot_id));

        const list = await app.get(SplitMaterialLotQueryService).list({ plantId: Number(ids.plant), size: 200 });

        const rows = list.items.filter((row) => bags.includes(row.lotId));
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(row).toMatchObject({
            goodsIssue: null,
            pickingOrder: { pickingOrderId: Number(order), pickingLineId: Number(line) },
            location: { locationId: Number(ids.materialLocation) },
          });
        }
      }));
    });

    describe('소포장 빼기 :unpick-lots — 잘못 집은 것을 출고 전에 바로잡는다 (사용자 결정 2026-12-21 · R2)', () => {
      function unpick(orderId: bigint, lineId: bigint, lotIds: bigint[], key: string = randomUUID()): request.Test {
        return request(app.getHttpServer())
          .post(`/api/logistics/picking-orders/${String(orderId)}/lines/${String(lineId)}:unpick-lots`)
          .set('Cookie', cookie).set('Idempotency-Key', key).set('X-Worker-No', `${PREFIX}-WK`)
          .send({ lotIds: lotIds.map(Number), businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT });
      }
      const linePicked = async (lineId: bigint): Promise<number> =>
        (await prisma.picking_line.findUniqueOrThrow({ where: { picking_line_id: lineId } })).picked_qty.toNumber();
      const boxAtSource = async (): Promise<{ onHand: number; picked: number }> => bagAtSource(ids.lot);
      const merges = (lotId: bigint) => prisma.inventory_transaction_line.count({
        where: { lot_id: lotId, inventory_transaction: { transaction_type_code: 'LOT_MERGE' } },
      });

      it('소포장을 빼면 원래 LOT 으로 합쳐지고(같은 위치 · LOT_MERGE 원장) 소포장은 폐번되며, 줄의 집은 양이 그만큼 준다', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [first, , third] = await pickBags(line, [30, 30, 30]);
        const [picked, box] = [await linePicked(line), await boxAtSource()];

        const res = await unpick(order, line, [third]).expect(200);

        expect(res.body.pickedQty).toBe(picked - 30);
        expect(res.body.pickedLots.map((lot: { lotId: number }) => lot.lotId)).not.toContain(Number(third));
        expect(res.body.pickedLots.map((lot: { lotId: number }) => lot.lotId)).toContain(Number(first));
        expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: third } })).lifecycle_status_code).toBe('VOIDED');
        expect(await bagAtSource(third)).toEqual({ onHand: 0, picked: 0 });
        expect(await boxAtSource()).toEqual({ onHand: box.onHand + 30, picked: box.picked });
        expect(await merges(third)).toBe(1);
      });

      it('소포장 둘을 한 번에 빼면 합침 원장이 한 건이고, 남은 것을 이어서 빼도 원장 번호가 겹치지 않는다', async () => {
        const { order, lines: [line] } = await releaseAndPick(100);
        const [first, second, third] = await pickBags(line, [40, 30, 30]);
        await unpick(order, line, [second, third]).expect(200);
        await unpick(order, line, [first]).expect(200);
        const ledgers = await prisma.inventory_transaction_line.groupBy({ by: ['inventory_transaction_id'], _count: true, orderBy: { inventory_transaction_id: 'asc' },
          where: { inventory_transaction: { transaction_type_code: 'LOT_MERGE', source_document_type_code: 'PICKING_LINE', source_document_id: line } } });
        expect(ledgers.map((ledger) => ledger._count)).toEqual([4, 2]);
      });

      it('나누지 않고 집은 LOT 을 빼면 집힘만 풀리고 줄의 집은 양이 0 이 될 수 있다', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [picked, box] = [await linePicked(line), await boxAtSource()];

        const res = await unpick(order, line, [ids.lot]).expect(200);

        expect(res.body.pickedQty).toBe(0);
        expect(await boxAtSource()).toEqual({ onHand: box.onHand, picked: box.picked - picked });
      });

      it('다른 소포장이 이미 출고됐어도 남은 소포장은 뺄 수 있다', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [first, second, third] = await pickBags(line, [30, 30, 30]);
        await issueLots(order, [{ pickingLineId: line, lotId: first, qty: 30 }]).expect(201);
        const picked = await linePicked(line);

        const res = await unpick(order, line, [second]).expect(200);

        expect(res.body.pickedQty).toBe(picked - 30);
        const lots = res.body.pickedLots as { lotId: number; issuedQty: number }[];
        expect(lots.filter((lot) => lot.lotId !== Number(ids.lot)).map((lot) => [lot.lotId, lot.issuedQty]))
          .toEqual([[Number(first), 30], [Number(third), 0]]);
      });

      it('이 줄에서 집은 LOT 이 아니면 400 — 소포장이 집은 양을 모두 덮은 줄의 원래 LOT 도 같다', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const picked = await linePicked(line);
        await pickBags(line, [30, 30, picked - 60]);

        const res = await unpick(order, line, [ids.lot]).expect(400);

        expect(res.body.errors).toEqual([expect.objectContaining({ field: 'lotIds[0]', code: 'INVALID', message: '이 줄에서 집은 자재가 아닙니다. 라벨을 다시 확인하세요.' })]);
        expect(await linePicked(line)).toBe(picked);
      });

      it('출고한 소포장 · 확정 전 출고에 든 소포장은 409', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [first, second] = await pickBags(line, [30, 30, 30]);
        await issueLots(order, [{ pickingLineId: line, lotId: first, qty: 30 }]).expect(201);
        await issueLots(order, [{ pickingLineId: line, lotId: second, qty: 30 }]).send({ postImmediately: false }).expect(201);

        const issued = await unpick(order, line, [first]).expect(409);
        const registered = await unpick(order, line, [second]).expect(409);

        expect(JSON.stringify(issued.body)).toContain('이미 출고한 자재는 뺄 수 없습니다.');
        expect(JSON.stringify(registered.body)).toContain('확정 전 출고에 들어 있는 자재는 뺄 수 없습니다.');
        expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: second } })).lifecycle_status_code).not.toBe('VOIDED');
      });

      it('닫힌 피킹 지시 · 생산 창고 W/O 출고 지시서는 409', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [bag] = await pickBags(line, [30]);

        await prisma.picking_order.update({ where: { picking_order_id: order }, data: { whole_lot: true } });
        const whole = await unpick(order, line, [bag]).expect(409);
        await prisma.picking_order.update({ where: { picking_order_id: order }, data: { whole_lot: false, status_code: 'COMPLETED' } });
        const closed = await unpick(order, line, [bag]).expect(409);

        expect(JSON.stringify(whole.body)).toContain('집기 취소로 빼세요.');
        expect(JSON.stringify(closed.body)).toContain('완료되거나 취소된 피킹 지시는 변경할 수 없습니다.');
        expect(await merges(bag)).toBe(0);
      });

      it('같은 요청을 다시 보내면 같은 응답이고 두 번 합치지 않는다 — 새 요청이면 이미 뺀 소포장이라 400', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        const [bag] = await pickBags(line, [30, 30]);
        const key = randomUUID();

        const once = await unpick(order, line, [bag], key).expect(200);
        const again = await unpick(order, line, [bag], key).expect(200);

        expect(again.body).toEqual(once.body);
        expect(await merges(bag)).toBe(1);
        await unpick(order, line, [bag]).expect(400);
      });

      it('소포장을 나눈 줄을 :pick 으로 줄이면 400 — 소포장 빼기를 쓴다', async () => {
        const { order, lines: [line] } = await releaseAndPick(90);
        await pickBags(line, [30, 30]);
        const picked = await linePicked(line);

        const res = await request(app.getHttpServer())
          .post(`/api/logistics/picking-orders/${String(order)}/lines/${String(line)}:pick`)
          .set('Cookie', cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', `${PREFIX}-WK`)
          .send({ pickedQty: picked - 30, businessDate: BUSINESS_DATE, occurredAt: OCCURRED_AT })
          .expect(400);

        expect(res.body.errors).toEqual([expect.objectContaining({ field: 'pickedQty', code: 'INVALID' })]);
        expect(await linePicked(line)).toBe(picked);
      });
    });

    describe('W/O 취소 때 집었지만 안 낸 양의 집힘을 푼다 — 소포장은 선반 재고로 남는다 (사용자 결정 2026-12-21)', () => {
      /** W/O 취소가 그 W/O 의 출고 요청을 정리하는 자리 — 이 준비의 계정에는 W/O 취소 권한이 없어 정리만 부른다. */
      async function cancelWorkOrder(workOrderId: bigint): Promise<void> {
        // W/O 취소는 새 규칙 요청(출발 창고 있음)만 정리한다(FR-009a) — 이 준비의 요청은 출발 창고가 없어 채운다.
        await prisma.material_issue_request.updateMany({ where: { work_order_id: workOrderId }, data: { source_warehouse_id: ids.materialWarehouse } });
        await prisma.$transaction((tx) => settleWorkOrderRequests(tx, app.get(DocumentStateService), { workOrderId, reason: 'WO_CANCELLED', appUserId: null }));
      }
      const lineOf = (lineId: bigint) => prisma.picking_line.findUnique({ where: { picking_line_id: lineId } });

      it('원래 LOT·소포장 모두 집힘이 풀리고, 소포장은 폐번되지 않고 재고 그대로 남는다', async () => {
        const { order, lines: [line], workOrderId } = await releaseAndPick(90);
        const picked = (await lineOf(line))?.picked_qty.toNumber() as number;
        const bags = await pickBags(line, [30, 30]);
        const box = await bagAtSource(ids.lot);

        await cancelWorkOrder(workOrderId);

        for (const bag of bags) {
          expect(await bagAtSource(bag)).toEqual({ onHand: 30, picked: 0 });
          expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: bag } })).lifecycle_status_code).not.toBe('VOIDED');
        }
        expect(await bagAtSource(ids.lot)).toEqual({ onHand: box.onHand, picked: box.picked - (picked - 60) });
        expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } })).status_code).toBe('CANCELLED');
        expect((await lineOf(line))?.picked_qty.toNumber()).toBe(0);
      });

      it('일부 출고한 줄은 출고한 양만 남고 지시는 그만큼으로 준다', async () => {
        const { order, lines: [line], workOrderId } = await releaseAndPick(90);
        const [first, second, third] = await pickBags(line, [30, 30, 30]);
        await issueLots(order, [{ pickingLineId: line, lotId: first, qty: 30 }]).expect(201);

        await cancelWorkOrder(workOrderId);

        const kept = await lineOf(line);
        expect([kept?.picked_qty.toNumber(), kept?.planned_qty.toNumber()]).toEqual([30, 30]);
        expect(await bagAtSource(second)).toEqual({ onHand: 30, picked: 0 });
        expect(await bagAtSource(third)).toEqual({ onHand: 30, picked: 0 });
      });

      it('선반에 남은 소포장을 다른 피킹 줄이 그대로 집어 일부만 내면 여느 LOT 처럼 나뉘어 나간다', async () => {
        const closed = await releaseAndPick(90);
        const [bag] = await pickBags(closed.lines[0], [30]);
        await cancelWorkOrder(closed.workOrderId);
        const next = await releaseAndPick(30);
        const [line] = next.lines;
        await prisma.picking_line.update({ where: { picking_line_id: line }, data: { lot_id: bag, location_id: ids.materialLocation, planned_qty: 30, picked_qty: 30 } });
        await prisma.inventory_balance.updateMany({ where: { lot_id: bag, location_id: ids.materialLocation }, data: { picked_qty: 30 } });

        const created = await issueLots(next.order, [{ pickingLineId: line, lotId: bag, qty: 10 }]).expect(201);

        const [issued] = created.body.lines as { lotId: number; splitFromLotId: number | null; issueQty: number }[];
        expect(issued).toMatchObject({ splitFromLotId: Number(bag), issueQty: 10 });
        expect(await bagAtSource(bag)).toEqual({ onHand: 20, picked: 20 });
      });

      it('집힘이 풀려 지워진 피킹 줄의 소포장도 라벨 목록에 남는다 — 창고는 재고가 있는 창고로 본다', async () => {
        const { order, lines: [line], workOrderId } = await releaseAndPick(90);
        const second = await prisma.picking_line.create({
          data: {
            picking_order_id: order, line_no: 2, item_id: ids.item, lot_id: ids.lot, location_id: ids.materialLocation,
            planned_qty: 60, picked_qty: 60, uom_id: ids.uom, status_code: 'REGISTERED',
          },
        });
        await prisma.inventory_balance.updateMany({ where: { lot_id: ids.lot, location_id: ids.materialLocation }, data: { picked_qty: { increment: 60 } } });
        const bags = await pickBags(second.picking_line_id, [30, 30]);
        await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 10 }]).expect(201);

        await cancelWorkOrder(workOrderId);

        expect(await lineOf(second.picking_line_id)).toBeNull();
        // 라벨 목록 권한(P-01-02)이 이 준비의 계정에 없어 조회 서비스를 부른다.
        const list = await app.get(SplitMaterialLotQueryService).list({ plantId: Number(ids.plant), size: 200 });
        const rows = list.items.filter((row) => bags.map(Number).includes(row.lotId));
        expect(rows).toHaveLength(2);
        for (const row of rows) expect(row).toMatchObject({ pickingOrder: null, sourceWarehouse: { warehouseId: Number(ids.materialWarehouse) } });
      });
    });

    it('봉지 없이 집은 라인은 지금처럼 출고 때 나눈다', async () => {
      const { order, lines: [line] } = await releaseAndPick(100);

      const created = await issueLots(order, [{ pickingLineId: line, lotId: ids.lot, qty: 100 }]).expect(201);

      const [issued] = created.body.lines as { lotId: number; splitFromLotId: number }[];
      expect(issued.splitFromLotId).toBe(Number(ids.lot));
      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(issued.lotId) } })).source_type_code).toBe('GOODS_ISSUE_SPLIT');
    });
  });

  /** LOT 의 위치별 보유. */
  async function lotStock(lotId: bigint): Promise<Record<string, number>> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
    return Object.fromEntries(rows.map((row) => [String(row.location_id), row.on_hand_qty.toNumber()]));
  }

  async function parentPicked(): Promise<number> {
    const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: ids.lot, location_id: ids.materialLocation } });
    return row.picked_qty.toNumber();
  }

  function splitLedgerCount(): Promise<number> {
    return prisma.inventory_transaction.count({ where: { source_document_type_code: 'GOODS_ISSUE_SPLIT', plant_id: ids.plant } });
  }

  async function childLots(): Promise<string[]> {
    const rows = await prisma.lot.findMany({ where: { parent_lot_id: ids.lot }, orderBy: { lot_id: 'asc' }, select: { lot_no: true } });
    return rows.map((row) => row.lot_no);
  }

  /** 배포로 요청·지시를 만들고 라인을 계획 수량만큼(또는 `pickQty` 만큼) 집는다. */
  async function releaseAndPick(
    orderQty: number,
    pickQty?: number,
    destinationLocationId: bigint | null = ids.wipLocation,
  ): Promise<{ order: bigint; lines: bigint[]; requestId: bigint; workOrderId: bigint }> {
    const workOrderId = await workOrder(destinationLocationId);
    await request(app.getHttpServer())
      .post(`/api/production/work-orders/${String(workOrderId)}:release`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '1')
      .send({ lotSize: orderQty })
      .expect(200);

    const requestRow = await prisma.material_issue_request.findFirstOrThrow({
      where: { work_order_id: workOrderId },
    });
    // 화면이 만든 출고(POST goods-issues)는 지금 규칙 요청의 흐름이다 — 피처 021 전에 만든 요청을 재현한다(통째 요청은 :complete).
    await prisma.material_issue_request.update({ where: { material_issue_request_id: requestRow.material_issue_request_id }, data: { whole_lot: false } });
    await prisma.material_issue_request_line.updateMany({ where: { material_issue_request_id: requestRow.material_issue_request_id }, data: { whole_lot: false } });
    await prisma.picking_order.updateMany({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestRow.material_issue_request_id }, data: { whole_lot: false } });
    // 위치 수령 회귀 테스트에서는 전환 전에 만들어진 요청을 재현한다.
    if (destinationLocationId !== null) {
      await prisma.material_issue_request.update({
        where: { material_issue_request_id: requestRow.material_issue_request_id },
        data: { destination_location_id: destinationLocationId },
      });
    }
    const orderWhere = { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestRow.material_issue_request_id };
    // 생산 창고 통째 지시서는 줄 없이 나온다(품목 단위 피킹 1단계) — 피처 021 전 지시서처럼 배정 줄을 만든다.
    const head = await prisma.picking_order.findFirstOrThrow({ where: orderWhere, include: { picking_line: true, warehouse: true } });
    if (head.picking_line.length === 0) {
      const requestLines = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestRow.material_issue_request_id } });
      const allocation = await allocateStock(prisma, {
        plantId: head.warehouse.plant_id, warehouseId: head.warehouse_id,
        demands: requestLines.map((l) => ({ lineNo: l.line_no, itemId: l.item_id, uomId: l.uom_id, qty: l.requested_qty })),
      });
      await prisma.picking_line.createMany({
        data: allocation.orders.flatMap((o) => o.lines).map((l, index) => ({
          picking_order_id: head.picking_order_id, line_no: index + 1, item_id: l.itemId, lot_id: l.lotId, location_id: l.locationId, planned_qty: l.plannedQty,
          uom_id: l.uomId, status_code: 'REGISTERED',
          material_issue_request_line_id: requestLines.find((r) => r.line_no === l.requestLineNo)?.material_issue_request_line_id ?? null,
        })),
      });
    }
    const orderRow = await prisma.picking_order.findFirstOrThrow({ where: orderWhere, include: { picking_line: { orderBy: { line_no: 'asc' } } } });
    // `:pick` 이 하는 일을 픽스처로 흉내 낸다 — 라인의 집은 양과 «잔액의 picked» 는 한 짝이다.
    // 잔액을 안 옮기면 출고의 피킹 소진이 0행을 만나 400 이 된다(`issue-posting.ts` R-4).
    // 생산 창고 공장이면 배정이 LOT 통째(피처 021)라 계획이 요청보다 클 수 있다 — 지금 규칙대로 요청만큼만 집는다.
    const requested = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestRow.material_issue_request_id } });
    for (const line of orderRow.picking_line) {
      const cap = requested.find((row) => row.material_issue_request_line_id === line.material_issue_request_line_id)?.requested_qty.toNumber();
      const picked = pickQty ?? Math.min(line.planned_qty.toNumber(), cap ?? Infinity);
      await prisma.picking_line.update({
        where: { picking_line_id: line.picking_line_id },
        data: { picked_qty: picked },
      });
      await prisma.inventory_balance.updateMany({
        where: { lot_id: line.lot_id, location_id: line.location_id },
        data: { picked_qty: { increment: picked } },
      });
    }
    return {
      order: orderRow.picking_order_id,
      lines: orderRow.picking_line.map((line) => line.picking_line_id),
      requestId: requestRow.material_issue_request_id,
      workOrderId,
    };
  }

  /**
   * W/O 출고 요청은 생산 지시 수량(100)을 넘지 못한다 — 소포장 2,000개 상한처럼 큰 수량은 요청·피킹 줄을 직접 늘린다.
   * `picked` 면 `:pick` 처럼 줄과 잔액의 집은 양도 함께 올린다.
   */
  async function widenLine(lineId: bigint, qty: number, picked: boolean): Promise<void> {
    const line = await prisma.picking_line.update({
      where: { picking_line_id: lineId }, data: { planned_qty: qty, ...(picked ? { picked_qty: qty } : {}) },
    });
    if (line.material_issue_request_line_id !== null) {
      await prisma.material_issue_request_line.update({ where: { material_issue_request_line_id: line.material_issue_request_line_id }, data: { requested_qty: qty } });
    }
    if (picked) {
      await prisma.inventory_balance.updateMany({ where: { lot_id: line.lot_id, location_id: line.location_id }, data: { picked_qty: { increment: qty } } });
    }
  }

  /** 모바일 `M-01-08` 과 같은 본문 — **도착지를 비워** 보낸다. */
  function issue(orderId: bigint, pickingLineIds: bigint[], qty = 100, sourceLocationId = ids.materialLocation): request.Test {
    return request(app.getHttpServer())
      .post('/api/logistics/goods-issues')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        issueTypeCode: 'PRODUCTION',
        sourceDocumentTypeCode: 'PICKING_ORDER',
        sourceDocumentId: Number(orderId),
        sourceWarehouseId: Number(ids.materialWarehouse),
        issuedAt: OCCURRED_AT,
        postImmediately: true,
        businessDate: BUSINESS_DATE,
        occurredAt: OCCURRED_AT,
        lines: pickingLineIds.map((pickingLineId) => ({
          pickingLineId: Number(pickingLineId),
          itemId: Number(ids.item),
          lotId: Number(ids.lot),
          issueQty: qty,
          uomId: Number(ids.uom),
          sourceLocationId: Number(sourceLocationId),
        })),
      });
  }

  async function ledgerLines(goodsIssueId: number): Promise<
    { from_location_id: bigint | null; to_location_id: bigint | null; to_warehouse_id: bigint | null }[]
  > {
    const transaction = await prisma.inventory_transaction.findFirstOrThrow({
      where: { source_document_type_code: 'GOODS_ISSUE', source_document_id: BigInt(goodsIssueId) },
    });
    return prisma.inventory_transaction_line.findMany({
      where: {
        inventory_transaction_id: transaction.inventory_transaction_id,
        business_date: transaction.business_date,
      },
      orderBy: { line_no: 'asc' },
      select: { from_location_id: true, to_location_id: true, to_warehouse_id: true },
    });
  }

  async function onHand(locationId: bigint): Promise<number> {
    const rows = await prisma.inventory_balance.findMany({ where: { location_id: locationId } });
    return rows.reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  }

  function pickingOrder(orderId: bigint) {
    return prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } });
  }

  async function workOrder(destinationLocationId: bigint | null): Promise<bigint> {
    const row = await prisma.work_order.create({
      data: {
        work_order_no: `${PREFIX}-WO${++seq}`,
        production_plan_id: ids.plan,
        routing_operation_id: ids.operation,
        item_id: ids.itemFg,
        order_qty: 100,
        uom_id: ids.uom,
        status_code: 'PLANNED',
        // 배포 전제 — 라인이 비면 `:release` 가 400 이다(omf-all-around#36).
        production_line_id: ids.productionLine,
        responsible_worker_id: ids.worker,
        default_wip_location_id: destinationLocationId,
        default_fg_location_id: destinationLocationId ?? ids.wipLocation,
        default_scrap_location_id: destinationLocationId,
      },
    });
    return row.work_order_id;
  }

  async function makeFixtures(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '출고검사법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '출고검사사업부' },
    });
    const plant = await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '출고검사공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    ids.plant = plant.plant_id;
    ids.productionLine = (
      await prisma.production_line.create({
        data: { plant_id: plant.plant_id, line_code: `${PREFIX}-LN`, line_name: '출고검사라인' },
      })
    ).production_line_id;
    ids.uom = (await prisma.uom.findFirstOrThrow()).uom_id;
    ids.itemFg = (await prisma.item.create({
      data: { item_code: `${PREFIX}-FG`, item_name: 'FG', item_type_code: 'FINISHED', base_uom_id: ids.uom },
    })).item_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${PREFIX}-A`, item_name: 'A', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.uom },
    })).item_id;

    const process = await prisma.process.create({
      data: { plant_id: plant.plant_id, process_code: `${PREFIX}-PR`, process_name: '사출', process_type_code: 'MACHINING' },
    });
    const routing = await prisma.routing.create({
      data: { item_id: ids.itemFg, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'CONFIRMED' },
    });
    ids.operation = (await prisma.routing_operation.create({
      data: { routing_id: routing.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: '사출' },
    })).routing_operation_id;
    const bom = await prisma.bom.create({
      data: {
        parent_item_id: ids.itemFg, bom_code: `${PREFIX}-BOM`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: 1, base_uom_id: ids.uom,
      },
    });
    await prisma.bom_component.create({
      data: {
        bom_id: bom.bom_id, component_item_id: ids.item, required_qty: 1,
        routing_operation_id: ids.operation, uom_id: ids.uom, sequence_no: 1,
      },
    });

    const warehouse = async (code: string, type: string) => {
      const wh = await prisma.warehouse.create({
        data: {
          plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${code}`,
          warehouse_name: code, warehouse_type_code: type, management_level_code: 'WAREHOUSE',
        },
      });
      const location = await prisma.location.create({
        data: { warehouse_id: wh.warehouse_id, location_code: `${PREFIX}-${code}-01`, location_name: code, location_type_code: 'DEFAULT' },
      });
      return { warehouseId: wh.warehouse_id, locationId: location.location_id };
    };
    const material = await warehouse('M1', 'MATERIAL');
    const wip = await warehouse('WIP', 'GENERAL');
    ids.materialWarehouse = material.warehouseId;
    ids.materialLocation = material.locationId;
    ids.wipWarehouse = wip.warehouseId;
    ids.wipLocation = wip.locationId;

    ids.worker = (await prisma.worker.create({
      data: { worker_no: `${PREFIX}-WK`, worker_name: '출고검사작업자', business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED' },
    })).worker_id;
    const lot = await prisma.lot.create({
      data: {
        lot_no: LOT_NO, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: plant.plant_id,
        initial_qty: 5000, uom_id: ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
        lifecycle_status_code: 'ACTIVE', expiry_date: new Date('2027-07-31T00:00:00.000Z'),
      },
    });
    ids.lot = lot.lot_id;
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
        warehouse_id: material.warehouseId, location_id: material.locationId, item_id: ids.item, lot_id: lot.lot_id,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
        on_hand_qty: 5000, uom_id: ids.uom,
      },
    });

    const order = await prisma.production_order.create({
      data: {
        production_order_no: `${PREFIX}-PO`, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
        item_id: ids.itemFg, order_qty: 100, uom_id: ids.uom, status_code: 'RECEIVED',
      },
    });
    ids.plan = (await prisma.production_plan.create({
      data: {
        production_order_id: order.production_order_id, plan_no: `${PREFIX}-PP`, plan_date: new Date(`${BUSINESS_DATE}T00:00:00.000Z`),
        planned_qty: 100, uom_id: ids.uom, bom_id: bom.bom_id, routing_id: routing.routing_id, status_code: 'CONFIRMED',
      },
    })).production_plan_id;

    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '출고검사', status_code: 'EMPLOYED' } });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '출고검사용' } });
    await prisma.role_permission.createMany({
      data: ['W-02-04', 'W-02-10', 'M-01-08', 'W-01-05', 'W-01-06', 'W-03-02', 'M-01-09', 'P-02-03'].map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const login = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    cookie = login.headers['set-cookie'] as unknown as string[];
  }

  async function cleanup(): Promise<void> {
    const plantScope = { plant: { plant_code: { startsWith: PREFIX } } };
    const workOrderScope = { work_order: { work_order_no: { startsWith: PREFIX } } };
    const warehouseScope = { warehouse: { warehouse_code: { startsWith: PREFIX } } };
    // ⛔ 원장은 트리거가 UPDATE·DELETE 를 막아 TRUNCATE 뿐이다. `goods_issue_line
    //    .inventory_transaction_line_id` FK 때문에 CASCADE 가 출고·입고 라인까지 함께 비운다
    //    (`logistics-goods-issue.e2e-spec.ts` 선례).
    await prisma.$executeRawUnsafe(
      `TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`,
    );
    // 분할 LOT 출고의 생산창고 입고(US3-1) — 라인·적치 지시는 위 TRUNCATE CASCADE 가 비운다.
    await prisma.putaway_task.deleteMany({ where: { shopfloor_receipt_line: { shopfloor_receipt: { goods_issue: { warehouse: { warehouse_code: { startsWith: PREFIX } } } } } } });
    await prisma.material_consumption.deleteMany({ where: workOrderScope });
    await prisma.shopfloor_receipt_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.shopfloor_receipt.deleteMany({ where: { goods_issue: { warehouse: { warehouse_code: { startsWith: PREFIX } } } } });
    await prisma.goods_issue_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.goods_issue.deleteMany({ where: { warehouse: { warehouse_code: { startsWith: PREFIX } } } });
    await prisma.goods_receipt_line.deleteMany({ where: { goods_receipt: { goods_receipt_no: { startsWith: PREFIX } } } });
    await prisma.goods_receipt.deleteMany({ where: { goods_receipt_no: { startsWith: PREFIX } } });
    await prisma.picking_line.deleteMany({ where: { picking_order: warehouseScope } });
    await prisma.picking_order.deleteMany({ where: warehouseScope });
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: workOrderScope } });
    await prisma.work_order_transfer_plan.deleteMany({ where: { to_work_order: workOrderScope.work_order } });
    await prisma.material_issue_request.deleteMany({ where: workOrderScope });
    await prisma.inventory_balance.deleteMany({ where: plantScope });
    await prisma.lot_lifecycle_history.deleteMany({ where: { lot: plantScope } });
    // 분할 계보(피처 008) — 부모·자식이 같은 공장이라 lot 은 한 문장으로 지운다.
    await prisma.lot_relation.deleteMany({ where: { lot_lot_relation_target_lot_idTolot: plantScope } });
    // 배포가 품목 PQC 기준 없이도 생략(SKIPPED) PQC 의뢰를 세운다(omf-all-around#366) — W/O 보다 먼저 지운다.
    await prisma.inspection_request.deleteMany({ where: workOrderScope });
    await prisma.lot.deleteMany({ where: plantScope });
    await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
    await prisma.production_plan.deleteMany({ where: { plan_no: { startsWith: PREFIX } } });
    await prisma.production_order.deleteMany({ where: { production_order_no: { startsWith: PREFIX } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: warehouseScope });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.bom_component.deleteMany({ where: { bom: { bom_code: { startsWith: PREFIX } } } });
    await prisma.bom.deleteMany({ where: { bom_code: { startsWith: PREFIX } } });
    await prisma.routing_operation.deleteMany({ where: { routing: { routing_code: { startsWith: PREFIX } } } });
    await prisma.routing.deleteMany({ where: { routing_code: { startsWith: PREFIX } } });
    await prisma.process.deleteMany({ where: { process_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: { startsWith: PREFIX } } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: { startsWith: PREFIX } } });
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
