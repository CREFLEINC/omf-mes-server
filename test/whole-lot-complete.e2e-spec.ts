/**
 * 피처 021 생산 창고 LOT 통째 출고 — 지시서 단위 출고 완료(omf-all-around#374 · S3).
 * quickstart Q2·Q3·Q5~Q7·Q13~Q15·Q19·Q20, US3-1~US3-7·US4-1~US4-3, FR-011~FR-017·FR-019, I-2·I-3, SC-001·SC-005.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { DocumentStateService } from '../src/core/document-state';
import { withFailingPickingClose } from './support/fail-picking-close';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workOrderIssueLines } from '../src/core/material-issue/work-order-issues';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { withSlowGoodsIssue } from './support/slow-goods-issue';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLC${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 출고 완료 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  async function q1(withC = true) {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const b = await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');
    const c = withC ? await fx.lot(s.l1, 'X', 80, '2026-10-03T00:00:00Z') : null;
    const released = await fx.released(s.lineId, 'X50', 3);
    return { s, a, b, c, orderId: released.orderId, requestId: released.request.material_issue_request_id, workOrderId: released.workOrderId };
  }
  const onHand = async (lotId: bigint, warehouseId: bigint) =>
    (await fx.balance(lotId)).filter((row) => row.warehouse_id === warehouseId).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0);
  const issueLines = (orderId: number) => prisma.goods_issue_line.findMany({
    where: { goods_issue: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } }, include: { goods_issue: true }, orderBy: { line_no: 'asc' },
  });
  const splitChildren = (lotIds: bigint[]) => prisma.lot.count({ where: { parent_lot_id: { in: lotIds } } });
  async function finish(orderId: number, confirmUnpicked?: boolean) {
    const preview = await fx.preview(orderId).expect(200);
    return { preview: preview.body, res: await fx.complete(orderId, { token: preview.body.token, ...(confirmUnpicked === undefined ? {} : { confirmUnpicked }) }) };
  }

  it('원장 이후 지시서 닫기 실패 — 자동 피킹·원장·기출고·완료 기록을 함께 롤백한다', async () => {
    const { s, a, b, orderId, requestId } = await q1(false);
    const before = await fx.lines(orderId);
    await withFailingPickingClose(app.get(DocumentStateService), async () => {
      const { res } = await finish(orderId, true);
      expect(res.status).toBe(500);
    });
    expect(await issueLines(orderId)).toEqual([]);
    expect([await onHand(a.lotId, s.wh), await onHand(b.lotId, s.wh)]).toEqual([100, 100]);
    expect(await fx.lines(orderId)).toEqual(before);
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } });
    expect(order).toMatchObject({ status_code: 'REGISTERED', completed_at: null, completion_mode_code: null });
    const req = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
    expect(req.status_code).toBe('REGISTERED');
    expect(req.material_issue_request_line.map((l) => l.issued_qty.toNumber())).toEqual([0]);
    expect(await prisma.audit_event.count({ where: { target_type_code: 'PICKING_ORDER', target_id: BigInt(orderId), event_type_code: 'COMPLETE' } })).toBe(0);
  });

  it('Q2·US3-1·US1-2·I-2·I-3·SC-001 피킹 0건 + 확인 완료 — 오래된 순 A·B 통째 출고, 분할 0, 기출고 200 > 요청 150, 요청·지시서 POSTED', async () => {
    const { s, a, b, orderId, requestId } = await q1(false);
    const { preview, res } = await finish(orderId, true);
    expect(preview).toMatchObject({ mode: 'UNPICKED', blockers: [], items: [{ itemId: Number(fx.items.X), requestedQty: 150, issueQty: 200, excessQty: 50, shortageQty: 0 }] });
    expect(preview.lots.map((lot: { lotNo: string; locationId: number; qty: number; recommended: boolean }) => [lot.lotNo, lot.locationId, lot.qty, lot.recommended]))
      .toEqual([[a.lotNo, Number(s.l1.locationId), 100, false], [b.lotNo, Number(s.l2.locationId), 100, false]]);
    expect(res.status).toBe(200);
    expect(res.body.goodsIssueNo).toEqual(expect.any(String));

    const lines = await issueLines(orderId);
    expect(lines.map((line) => [line.lot_id, line.issue_qty.toNumber(), line.picking_line_id !== null, line.goods_issue.issue_type_code, line.goods_issue.status_code]))
      .toEqual([[a.lotId, 100, true, 'PRODUCTION', 'POSTED'], [b.lotId, 100, true, 'PRODUCTION', 'POSTED']]);
    expect(await splitChildren([a.lotId, b.lotId])).toBe(0);
    expect([await onHand(a.lotId, s.wh), await onHand(b.lotId, s.wh)]).toEqual([0, 0]);
    const request = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
    expect([request.status_code, request.material_issue_request_line[0].issued_qty.toNumber()]).toEqual(['POSTED', 200]);
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } });
    expect(order).toMatchObject({ status_code: 'POSTED', completion_mode_code: 'UNPICKED', completed_worker_id: fx.pda.workerId, completed_terminal_id: fx.pda.terminalId });
    expect(await prisma.audit_event.count({ where: { target_type_code: 'PICKING_ORDER', target_id: BigInt(orderId), event_type_code: 'COMPLETE' } })).toBe(1);
    expect(await prisma.audit_event.count({ where: { target_type_code: 'GOODS_ISSUE', target_id: BigInt(res.body.goodsIssueId), event_type_code: 'CREATE' } })).toBe(1);
    expect(res.body.pickingOrder.completion).toMatchObject({ modeCode: 'UNPICKED', goodsIssueNo: res.body.goodsIssueNo, terminalCode: expect.any(String), workerName: expect.any(String) });
  });

  it('⭐ 저장이 실패하면 그대로이고, 같은 키로 다시 보내면 한 번만 출고한다', async () => {
    const { s, a, orderId } = await q1(false);
    const { token } = (await fx.preview(orderId).expect(200)).body;
    const [key, occurredAt] = [randomUUID(), new Date().toISOString()];
    await expectOnceAfterFailure(
      prisma, () => fx.complete(orderId, { token, confirmUnpicked: true }).set('Idempotency-Key', key).send({ occurredAt }), 200, () => onHand(a.lotId, s.wh),
    );
    expect(await onHand(a.lotId, s.wh)).toBe(0);
  });

  it('출고 완료가 5초를 넘겨도 200 — 출고는 커밋됐는데 응답만 500 이 되지 않는다', async () => {
    const { a, b, orderId } = await q1(false);
    await withSlowGoodsIssue(prisma, 6, async () => {
      const { res } = await finish(orderId, true);
      expect(res.status).toBe(200);
    });
    expect((await issueLines(orderId)).map((line) => line.lot_id)).toEqual([a.lotId, b.lotId]);
  });

  it('Q3·SC-004 피킹 0건인데 confirmUnpicked 없으면 422 UNPICKED_CONFIRM_REQUIRED — 재고 그대로', async () => {
    const { s, a, orderId } = await q1(false);
    const { res } = await finish(orderId);
    expect(res.status).toBe(422);
    expect(res.body.errors[0]).toMatchObject({ code: 'UNPICKED_CONFIRM_REQUIRED' });
    expect(await onHand(a.lotId, s.wh)).toBe(100);
    expect(await issueLines(orderId)).toEqual([]);
  });

  it('Q5·US3-2 다 집음 — 집은 A·C 만 출고(추천 외 포함), B 는 재고 그대로·줄 삭제, 모드 PICKED', async () => {
    const { s, a, b, c, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, (c as { lotNo: string }).lotNo).expect(200);
    const { preview, res } = await finish(orderId);
    expect(preview).toMatchObject({ mode: 'PICKED', blockers: [], items: [{ requestedQty: 150, issueQty: 180, excessQty: 30 }] });
    expect(res.status).toBe(200);
    expect((await issueLines(orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[a.lotId, 100], [c?.lotId, 80]]);
    expect(await splitChildren([a.lotId, c?.lotId as bigint])).toBe(0);
    const [bRow] = await fx.balance(b.lotId);
    expect([bRow.on_hand_qty.toNumber(), bRow.picked_qty.toNumber()]).toEqual([100, 0]);
    expect((await fx.lines(orderId)).some((line) => line.lot_id === b.lotId)).toBe(false);
    expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } })).completion_mode_code).toBe('PICKED');
    expect(s).toBeDefined();
  });

  it('Q6·US3-3 덜 집음 — 409 PICKING_INCOMPLETE(자재·집을 양 50), 출고 없음', async () => {
    const { a, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const { preview, res } = await finish(orderId);
    expect(preview.blockers).toEqual([{ code: 'PICKING_INCOMPLETE', itemId: Number(fx.items.X), remainingQty: 50 }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'PICKING_INCOMPLETE', message: '피킹을 시작한 지시서는 모든 자재를 피킹해야 출고할 수 있습니다.', blockers: preview.blockers });
    expect(await issueLines(orderId)).toEqual([]);
  });

  it('#469 집기 전 출고 예정·위치 안내는 지금 집을 수 있는 LOT 만 · 집을 LOT 이 없으면 집을 LOT 없음(하나도 못 집음)', async () => {
    const { a, b, orderId, s } = await q1(false);
    const first = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    await fx.pickLot(first.orderId, b.lotNo).expect(200);

    const half = await fx.detail(orderId).expect(200);
    expect(half.body.items[0]).toMatchObject({ pickedQty: 0, remainingQty: 150, plannedIssueQty: 100, excessQty: 0, fullyPicked: false, noLotLeft: false });
    expect(half.body.items[0].locations.map((l: { locationId: number; qty: number }) => [l.locationId, l.qty])).toEqual([[Number(s.l1.locationId), 100]]);
    expect(a.lotNo).toEqual(expect.any(String));

    // A 는 다른 W/O 로 나갔다 — 이 창고 잔액이 0.
    await prisma.inventory_balance.updateMany({ where: { lot_id: a.lotId, warehouse_id: s.wh }, data: { on_hand_qty: 0 } });
    const none = await fx.detail(orderId).expect(200);
    expect(none.body.items[0]).toMatchObject({ pickedQty: 0, remainingQty: 150, plannedIssueQty: 0, fullyPicked: true, noLotLeft: true });
    expect([none.body.lines, none.body.items[0].locations, none.body.pickingOrder.stockAvailable]).toEqual([[], [], false]);
  });

  it('#469 추천 줄이 없는 요청 자재도 창고에 집을 LOT 이 있으면 집을 LOT 없음이 아니다', async () => {
    const { orderId } = await q1(false);
    // 배정이 추천 줄을 못 만든 자재와 같은 모양 — 요청 줄만 있고 피킹 줄은 없다.
    await prisma.picking_line.deleteMany({ where: { picking_order_id: orderId } });
    const detail = await fx.detail(orderId).expect(200);
    expect(detail.body.lines).toEqual([]);
    // 집기 전 출고 예정은 «지금 완료하면 나갈 양»(A 100 · B 100) — 추천 줄이 없어도 같다(품목 단위 피킹 1단계 ②).
    expect(detail.body.items[0]).toMatchObject({ pickedQty: 0, plannedIssueQty: 200, fullyPicked: false, noLotLeft: false });
  });

  it('Q7·US3-4 더 집을 LOT 이 없으면 다 집음 — A 만 출고, 부족 50 남아 요청 REGISTERED·지시서 POSTED', async () => {
    const { a, b, orderId, requestId, s } = await q1(false);
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    await fx.pickLot(other.orderId, b.lotNo).expect(200);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const detail = await fx.detail(orderId).expect(200);
    expect(detail.body.items[0]).toMatchObject({ remainingQty: 50, fullyPicked: true, noLotLeft: true });
    const { preview, res } = await finish(orderId);
    expect(preview).toMatchObject({ mode: 'PICKED', blockers: [], items: [{ issueQty: 100, shortageQty: 50 }] });
    expect(res.status).toBe(200);
    const request = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
    expect([request.status_code, request.material_issue_request_line[0].issued_qty.toNumber()]).toEqual(['REGISTERED', 100]);
    expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } })).status_code).toBe('POSTED');
  });

  it('덜 내보내고 끝난 요청의 나머지로 새로 낸 지시서만 additional 이 참이다 — 앞 지시서가 취소됐으면 거짓', async () => {
    const { a, b, orderId, requestId, s } = await q1(false);
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    await fx.pickLot(other.orderId, b.lotNo).expect(200);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const flags = async () => {
      const list = await fx.http().get('/api/logistics/picking-orders').query({ sourceDocumentTypeCode: 'MATERIAL_ISSUE_REQUEST', sourceDocumentId: Number(requestId) })
        .set('Cookie', fx.cookie).expect(200);
      return (list.body.items as { pickingOrderId: number; additional: boolean }[])
        .sort((x, y) => x.pickingOrderId - y.pickingOrderId).map((row) => row.additional);
    };
    expect(await flags()).toEqual([false]);

    expect((await finish(orderId)).res.status).toBe(200);
    expect(await flags()).toEqual([false, true]);
    const next = await prisma.picking_order.findFirstOrThrow({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId, status_code: 'REGISTERED' },
    });
    expect((await fx.detail(Number(next.picking_order_id)).expect(200)).body.pickingOrder.additional).toBe(true);

    await prisma.picking_order.update({ where: { picking_order_id: orderId }, data: { status_code: 'CANCELLED' } });
    expect(await flags()).toEqual([false, false]);
  });

  it('US3-5 모두 집기 취소하면 피킹 0건 방식(UNPICKED)으로 완료', async () => {
    const { a, b, orderId } = await q1(false);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.unpickLot(orderId, a.lotId).expect(200);
    const { preview, res } = await finish(orderId, true);
    expect(preview.mode).toBe('UNPICKED');
    expect(res.status).toBe(200);
    expect((await issueLines(orderId)).map((line) => line.lot_id)).toEqual([a.lotId, b.lotId]);
  });

  it('Q13·US3-6 미리보기 뒤 B 를 다른 지시서가 집으면 409 COMPLETION_CHANGED + 새 목록(B 대신 C)', async () => {
    const { s, a, b, c, orderId } = await q1();
    const preview = await fx.preview(orderId).expect(200);
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    await fx.pickLot(other.orderId, b.lotNo).expect(200);
    const res = await fx.complete(orderId, { token: preview.body.token, confirmUnpicked: true }).expect(409);
    expect(res.body.code).toBe('COMPLETION_CHANGED');
    expect(res.body.preview.lots.map((lot: { lotNo: string }) => lot.lotNo)).toEqual([a.lotNo, c?.lotNo]);
    expect(res.body.preview.token).not.toBe(preview.body.token);
    await fx.complete(orderId, { token: res.body.preview.token, confirmUnpicked: true }).expect(200);
    expect((await issueLines(orderId)).map((line) => line.lot_id)).toEqual([a.lotId, c?.lotId]);
  });

  it('Q14·FR-015 집은 LOT 에 수동 보류가 걸리면 409 LOT_HELD — 재고·집은 양 그대로', async () => {
    const { a, c, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, (c as { lotNo: string }).lotNo).expect(200);
    await prisma.lot_hold.create({ data: { lot_id: a.lotId, reason_code: 'OTHER', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });
    const { preview, res } = await finish(orderId);
    expect(preview.blockers).toEqual([{ code: 'LOT_HELD', lotNo: a.lotNo, reasonCode: 'OTHER' }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'LOT_HELD', blockers: preview.blockers });
    const [row] = await fx.balance(a.lotId);
    expect([row.on_hand_qty.toNumber(), row.picked_qty.toNumber()]).toEqual([100, 100]);
  });

  it('Q15·US3-7·FR-016·SC-005 두 번째 완료는 409 ALREADY_COMPLETED, 동시 둘은 하나만 — 출고 1건', async () => {
    const { orderId } = await q1(false);
    const preview = await fx.preview(orderId).expect(200);
    const both = await Promise.all([1, 2].map(() => fx.complete(orderId, { token: preview.body.token, confirmUnpicked: true })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)?.body).toMatchObject({ code: 'ALREADY_COMPLETED', meta: { completedByName: expect.any(String), completedAt: expect.any(String) } });
    expect(await prisma.goods_issue.count({ where: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } })).toBe(1);
    expect((await fx.complete(orderId, { token: preview.body.token, confirmUnpicked: true }).expect(409)).body.code).toBe('ALREADY_COMPLETED');
    expect((await fx.preview(orderId).expect(409)).body.code).toBe('ALREADY_COMPLETED');
  });

  it('FR-019 M-01-16 없는 계정은 미리보기·완료 403, POP 단말은 401', async () => {
    const { orderId } = await q1(false);
    const m0108 = await fx.account('C8', ['M-01-08']);
    const pop = await fx.terminal('POP');
    await fx.preview(orderId, m0108).expect(403);
    await fx.complete(orderId, { token: 'x', confirmUnpicked: true }, m0108).expect(403);
    await fx.preview(orderId, pop).expect(401);
    await fx.complete(orderId, { token: 'x', confirmUnpicked: true }, pop).expect(401);
  });

  it('Q19 완료 뒤 W/O 귀속 출고(집은 A·C) — 020 소모 대조·019 반납 귀속이 읽는 출고 줄 → 피킹 줄 → 요청 줄 경로', async () => {
    const { a, c, orderId, workOrderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, (c as { lotNo: string }).lotNo).expect(200);
    await (await finish(orderId)).res;
    const issued = await workOrderIssueLines(prisma, workOrderId);
    expect(issued.map((line) => [line.lotId, line.qty.toNumber()])).toEqual([[a.lotId, 100], [c?.lotId, 80]]);
  });

  it('Q20·US4-1~US4-3 W-02-11 상세 — 줄 아래 LOT(집기 전 없음 · 출고됨)·출고 예정·초과·완료 기록(「피킹 기록 없음」은 UNPICKED)', async () => {
    const { s, a, c, orderId, requestId } = await q1();
    await prisma.location.update({ where: { location_id: s.l1.locationId }, data: { alias_name: '통째A열' } });
    const before = await fx.http().get(`/api/logistics/material-issue-requests/${requestId}`).set('Cookie', fx.cookie).expect(200);
    expect(before.body.lines[0]).toMatchObject({ requestedQty: 150, plannedIssueQty: 150, excessQty: 0, lots: [] });
    expect(before.body.materialIssueRequest.completion).toBeNull();

    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, (c as { lotNo: string }).lotNo).expect(200);
    await (await finish(orderId)).res;
    const after = await fx.http().get(`/api/logistics/material-issue-requests/${requestId}`).set('Cookie', fx.cookie).expect(200);
    expect(after.body.materialIssueRequest).toMatchObject({ wholeLot: true, completion: { modeCode: 'PICKED', completedByName: expect.any(String) } });
    expect(after.body.lines[0]).toMatchObject({ requestedQty: 150, issuedQty: 180, plannedIssueQty: 180, excessQty: 30 });
    expect(after.body.lines[0].lots).toEqual([
      { lotNo: a.lotNo, locationCode: expect.any(String), locationAliasName: '통째A열', qty: 100, recommended: false, issued: true },
      { lotNo: c?.lotNo, locationCode: expect.any(String), locationAliasName: '통째A열', qty: 80, recommended: false, issued: true },
    ]);

    const unpicked = await q1(false);
    await (await finish(unpicked.orderId, true)).res;
    const record = await fx.http().get(`/api/logistics/material-issue-requests/${unpicked.requestId}`).set('Cookie', fx.cookie).expect(200);
    expect(record.body.materialIssueRequest.completion).toMatchObject({ modeCode: 'UNPICKED', completedAt: expect.any(String), workerName: expect.any(String) });
  });
  it('FR-016 · T044 출고 완료 뒤 수량 증량은 409 STATE_LOCKED — 출고 완료가 두 번 열리지 않는다', async () => {
    const { a, b, orderId, requestId, s } = await q1(false);
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    await fx.pickLot(other.orderId, b.lotNo).expect(200);
    await fx.pickLot(orderId, a.lotNo).expect(200);
    expect((await finish(orderId)).res.status).toBe(200);
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
    expect(row.status_code).toBe('REGISTERED');
    const res = await fx.http().put(`/api/logistics/material-issue-requests/${requestId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: row.version_no, lines: [{ materialIssueRequestLineId: Number(row.material_issue_request_line[0].material_issue_request_line_id), requestedQty: 180 }] })
      .expect(409);
    expect(res.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED', message: '출고 완료된 LOT 통째 요청은 수량을 고칠 수 없습니다.' });
    // 완료한 지시서 + 남은 50 을 맡은 다음 지시서(완료 뒤 바로 낸다) — 거절된 수정은 더 쓰지 않았다.
    expect(await prisma.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } })).toBe(2);
  });
  it('FR-023 · T046 출고 완료일 — 완료면 출고 업무일, 정리로 닫힘이면 닫힌 날, 진행 중이면 null', async () => {
    const listed = async (requestId: bigint) => {
      const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } });
      const res = await fx.http().get('/api/logistics/material-issue-requests').query({ q: row.issue_request_no, size: 10 }).set('Cookie', fx.cookie).expect(200);
      return res.body.items.find((item: { materialIssueRequestId: number }) => item.materialIssueRequestId === Number(requestId)).issueCompletedDate;
    };
    const done = await q1(false);
    expect(await listed(done.requestId)).toBeNull();
    await (await finish(done.orderId, true)).res;
    expect(await listed(done.requestId)).toBe(fx.today);

    const short = await q1(false);
    const other = await fx.released(await fx.lineBeside(short.s.lineId), 'X20');
    await fx.pickLot(other.orderId, short.b.lotNo).expect(200);
    await fx.pickLot(short.orderId, short.a.lotNo).expect(200);
    await (await finish(short.orderId)).res;
    expect(await listed(short.requestId)).toBeNull();
    const wo = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: short.workOrderId } });
    await fx.http().post(`/api/production/work-orders/${short.workOrderId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(wo.version_no)).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);
    expect(await listed(short.requestId)).toBe(fx.today);
    const detail = await fx.http().get(`/api/logistics/material-issue-requests/${short.requestId}`).set('Cookie', fx.cookie).expect(200);
    expect(detail.body.materialIssueRequest.issueCompletedDate).toBe(fx.today);
  });
  it('FR-023a · T048 출고 완료일 정렬 — desc/asc, null 맨 뒤, 같은 날 id 역순, 2쪽째도 이어짐', async () => {
    const day = (offset: number) => new Date(new Date(`${fx.today}T00:00:00Z`).getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    const completeOn = async (businessDate: string) => {
      const made = await q1(false);
      const preview = await fx.preview(made.orderId).expect(200);
      await fx.as(fx.http().post(`/api/logistics/picking-orders/${made.orderId}:complete`).set('Idempotency-Key', randomUUID()), fx.pda)
        .send({ token: preview.body.token, confirmUnpicked: true, businessDate }).expect(200);
      return Number(made.requestId);
    };
    const old = await completeOn(day(-2));
    const sameA = await completeOn(day(-1));
    const sameB = await completeOn(day(-1));
    const open = Number((await q1(false)).requestId);
    const list = async (sort: string, page = 1, size = 100) =>
      (await fx.http().get('/api/logistics/material-issue-requests').query({ plantId: Number(fx.ids.p1), sort, page, size }).set('Cookie', fx.cookie).expect(200)).body;
    const mine = (items: { materialIssueRequestId: number }[]) => items.map((i) => i.materialIssueRequestId).filter((id) => [old, sameA, sameB, open].includes(id));

    const desc = await list('issueCompletedDate,desc');
    expect(mine(desc.items)).toEqual([sameB, sameA, old, open]);
    const dates = desc.items.map((i: { issueCompletedDate: string | null }) => i.issueCompletedDate);
    const firstNull = dates.indexOf(null);
    expect(dates.slice(firstNull).every((d: string | null) => d === null)).toBe(true);
    expect(dates.slice(0, firstNull)).toEqual([...dates.slice(0, firstNull)].sort().reverse());
    const asc = await list('issueCompletedDate,asc');
    expect(mine(asc.items)).toEqual([old, sameB, sameA, open]);

    const pages = [];
    for (let page = 1; page <= Math.ceil(desc.page.total / 3); page += 1) {
      const body = await list('issueCompletedDate,desc', page, 3);
      expect(body.page.total).toBe(desc.page.total);
      pages.push(...body.items.map((i: { materialIssueRequestId: number }) => i.materialIssueRequestId));
    }
    expect(pages).toEqual(desc.items.map((i: { materialIssueRequestId: number }) => i.materialIssueRequestId));
    await fx.http().get('/api/logistics/material-issue-requests').query({ sort: 'productionDate,desc' }).set('Cookie', fx.cookie).expect(400);

    // FR-023b — 출고 완료일 하나로 거른다. 정렬과 함께 써도 된다. 날짜 아닌 값은 400.
    const on = async (date: string, sort?: string) =>
      (await fx.http().get('/api/logistics/material-issue-requests').query({ plantId: Number(fx.ids.p1), issueCompletedDate: date, size: 100, ...(sort ? { sort } : {}) })
        .set('Cookie', fx.cookie).expect(200)).body;
    const onDay1 = await on(day(-1));
    expect(mine(onDay1.items)).toEqual([sameB, sameA]);
    expect(onDay1.items.every((i: { issueCompletedDate: string | null }) => i.issueCompletedDate === day(-1))).toBe(true);
    expect(onDay1.page.total).toBe(onDay1.items.length);
    expect(mine((await on(day(-2), 'issueCompletedDate,asc')).items)).toEqual([old]);
    await fx.http().get('/api/logistics/material-issue-requests').query({ issueCompletedDate: 'yesterday' }).set('Cookie', fx.cookie).expect(400);
  });
});
