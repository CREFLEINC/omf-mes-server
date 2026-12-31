/** 출고 취소의 원천 복원 — 피킹은 그대로라 돌아온 LOT 을 바로 다시 출고한다(사용자 결정 2026-12-30). */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { GoodsIssueService } from '../src/logistics/goods-issue/goods-issue.service';
import { DocumentCancelService } from '../src/logistics/document-progress/document-cancel.service';
import { DocumentCancelExecuteService } from '../src/logistics/document-progress/document-cancel-execute.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { PickingPickService } from '../src/logistics/picking/picking-pick.service';
import { IF_OTHER_ISSUE, outboxMessageKey } from '../src/core/outbox';
import { OutboundRows } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { WorkOrderCancelService } from '../src/production/work-order/work-order-cancel.service';
import { sentPerIssue } from '../src/integration/erp/send/work-order-consumption';
import { WholeLotFixture } from './support/whole-lot-fixture';

describe('출고 취소 후 원천 복원', () => {
  let app: INestApplication;
  let db: PrismaService;
  let fx: WholeLotFixture;
  let cancelRouteId: bigint | null = null;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    db = app.get(PrismaService);
    fx = new WholeLotFixture(app, db, `CR${randomUUID().slice(0, 6)}`);
    await fx.setup();
    cancelRouteId = await seedRouteIfAbsent(db, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
  });
  afterAll(async () => {
    await removeRoute(db, cancelRouteId);
    await app.close();
  });

  it.each([[false, false, false, false], [false, true, false, false], [false, false, true, false], [true, false, false, false], [true, false, false, true]])('whole=%s fullPlan=%s otherIssue=%s followup=%s: 취소 복원', async (whole, fullPlan, otherIssue, followup) => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', followup ? 3 : 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    let id: bigint;
    if (whole) {
      const preview = (await fx.preview(mine.orderId).expect(200)).body;
      const res = await fx.complete(mine.orderId, { token: preview.token }).expect(200);
      id = BigInt(res.body.goodsIssueId);
    } else {
      // 일반 출고 경로 진입을 위한 이전 방식 지시서 재현. 실제 생성/전기/취소 서비스는 그대로 실행한다.
      await db.picking_order.update({ where: { picking_order_id: mine.orderId }, data: { whole_lot: false } });
      if (fullPlan) {
        const [original] = await fx.lines(mine.orderId);
        await app.get(PickingPickService).pick(mine.orderId, Number(original.picking_line_id), { pickedQty: 40, expectedPickedQty: 100, businessDate: fx.today, occurredAt: new Date().toISOString() }, { workerNo: fx.pda.workerNo, appUserId: Number(fx.ids.user) });
        await db.picking_line.update({ where: { picking_line_id: original.picking_line_id }, data: { planned_qty: 40 } });
      }
      const [line] = await fx.lines(mine.orderId);
      const res = await app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId,
        sourceWarehouseId: Number(scene.wh), issuedAt: new Date().toISOString(), businessDate: fx.today, occurredAt: new Date().toISOString(), postImmediately: true,
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: 40, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      }, Number(fx.ids.user), (work) => db.$transaction(work));
      id = BigInt(res.detail.goodsIssue.goodsIssueId);
      if (otherIssue) await app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId,
        sourceWarehouseId: Number(scene.wh), issuedAt: new Date().toISOString(), businessDate: fx.today, occurredAt: new Date().toISOString(), postImmediately: true,
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: 20, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      }, Number(fx.ids.user), (work) => db.$transaction(work));
    }
    const issue = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', id, issue.version_no, '진단 취소', Number(fx.ids.user));
    // 승인 엔진 자체는 기존 E2E 범위. 여기서는 승인 완료 상태만 준비하고 실제 취소 서비스와 역전기를 검증한다.
    await db.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
    const requested = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    await app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, requested.version_no, Number(fx.ids.user));
    expect((await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).status_code).toBe('CANCELLED');
    const active = await db.goods_issue.count({ where: { source_document_type_code: 'PICKING_ORDER', source_document_id: BigInt(mine.orderId), status_code: 'POSTED' } });
    expect(active).toBe(otherIssue ? 1 : 0);
    const req = await db.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: mine.request.material_issue_request_id }, include: { material_issue_request_line: true } });
    expect(req.material_issue_request_line[0].issued_qty.toNumber()).toBe(otherIssue ? 20 : 0);
    const order = await db.picking_order.findUniqueOrThrow({ where: { picking_order_id: mine.orderId } });
    expect(order.status_code).toBe(followup ? 'CANCELLED' : 'REGISTERED');
    expect(req.status_code).toBe('REGISTERED');
    expect((await fx.lines(mine.orderId)).reduce((sum, line) => sum + line.picked_qty.toNumber(), 0)).toBe(followup ? 0 : fullPlan ? 40 : 100);
    const parentBalances = await fx.balance(lot.lotId);
    expect(parentBalances.reduce((sum, row) => sum + row.picked_qty.toNumber(), 0)).toBe(followup || fullPlan ? 0 : whole ? 100 : otherIssue ? 40 : 60);
    const issuedLine = await db.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: id } });
    expect((await fx.balance(issuedLine.lot_id)).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(whole ? 100 : 40);
    expect(order.completed_at).toBeNull();
    if (followup) {
      expect(await db.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: mine.request.material_issue_request_id, status_code: 'REGISTERED' } })).toBe(1);
    } else if (whole) {
      const preview = (await fx.preview(mine.orderId).expect(200)).body;
      await fx.complete(mine.orderId, { token: preview.token }).expect(200);
    } else {
      const returned = (await fx.lines(mine.orderId)).find((line) => line.lot_id === issuedLine.lot_id);
      if (!returned) throw new Error('반환 LOT 피킹 라인 없음');
      expect(returned.picked_qty.toNumber()).toBe(40);
      const reissued = await app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId,
        sourceWarehouseId: Number(scene.wh), issuedAt: new Date().toISOString(), businessDate: fx.today, occurredAt: new Date().toISOString(), postImmediately: true,
        lines: [{ pickingLineId: Number(returned.picking_line_id), itemId: Number(returned.item_id), lotId: Number(returned.lot_id), issueQty: 40, uomId: Number(returned.uom_id), sourceLocationId: returned.location_id === null ? 0 : Number(returned.location_id) }],
      }, Number(fx.ids.user), (work) => db.$transaction(work));
      expect(reissued.detail.goodsIssue.statusCode).toBe('POSTED');
      expect((await db.material_issue_request_line.findMany({ where: { material_issue_request_id: mine.request.material_issue_request_id } }))[0].issued_qty.toNumber()).toBe(otherIssue ? 60 : 40);
    }

  });
  it('완료 복원 중 실패하면 역전기·기출고·취소 상태도 롤백하고 재시도한다', async () => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    const preview = (await fx.preview(mine.orderId).expect(200)).body;
    const res = await fx.complete(mine.orderId, { token: preview.token }).expect(200);
    const id = BigInt(res.body.goodsIssueId);
    const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', id, 1, '복원 실패 검증', Number(fx.ids.user));
    await db.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
    const requested = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    await db.$executeRawUnsafe(`CREATE FUNCTION public.e2e_cancel_restore_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'RESTORE_FAILURE'; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER e2e_cancel_restore_fail BEFORE UPDATE ON logistics.picking_order FOR EACH ROW WHEN (NEW.picking_order_id = ${BigInt(mine.orderId)}) EXECUTE FUNCTION public.e2e_cancel_restore_fail()`);
    try {
      await expect(app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, requested.version_no, Number(fx.ids.user))).rejects.toThrow();
      expect((await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } })).status_code).toBe('CANCEL_REQUESTED');
      expect((await fx.balance(lot.lotId)).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(0);
      expect((await fx.lines(mine.orderId))[0].picked_qty.toNumber()).toBe(100);
      expect((await db.material_issue_request_line.findMany({ where: { material_issue_request_id: mine.request.material_issue_request_id } }))[0].issued_qty.toNumber()).toBe(100);
      expect(await db.document_cancellation.count({ where: { document_type_code: 'GOODS_ISSUE', document_id: id } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER e2e_cancel_restore_fail ON logistics.picking_order');
      await db.$executeRawUnsafe('DROP FUNCTION public.e2e_cancel_restore_fail()');
    }
    const results = await Promise.allSettled([1, 2].map(() => app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, requested.version_no, Number(fx.ids.user))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const done = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
    await expect(app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, done.version_no, Number(fx.ids.user))).rejects.toThrow();
    expect((await db.material_issue_request_line.findMany({ where: { material_issue_request_id: mine.request.material_issue_request_id } }))[0].issued_qty.toNumber()).toBe(0);
  });

  /** 승인까지 끝낸 출고 취소 — 승인 엔진은 다른 e2e 범위다. */
  const cancelIssue = async (issueId: bigint) => {
    const issue = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', issueId, issue.version_no, '취소', Number(fx.ids.user));
    await db.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
    const requested = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    await app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', issueId, requested.version_no, Number(fx.ids.user));
  };
  const completeWhole = async (orderId: number) => {
    const preview = (await fx.preview(orderId).expect(200)).body;
    return BigInt((await fx.complete(orderId, { token: preview.token }).expect(200)).body.goodsIssueId);
  };
  const cancelWorkOrder = async (workOrderId: bigint) => {
    const row = await db.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await app.get(WorkOrderCancelService).cancel(Number(workOrderId), row.version_no, { reasonCode: 'OTHER' }, Number(fx.ids.user));
  };
  /** 실적 없이 미달 마감한다 — 작업 시작은 다른 e2e 범위라 상태만 옮기고, 마감은 실제 API 로 한다. */
  const closeWorkOrder = async (workOrderId: bigint) => {
    const row = await db.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'IN_PROGRESS' } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:close`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(row.version_no))
      .send({ remainderDispositionCode: 'WRITE_OFF', reasonCode: 'MATERIAL_SHORTAGE' }).expect(200);
  };
  /** 줄 단위로 집는 지시서(창고 보충 등) — 통째 표시를 내려 재현한다. */
  const asLinePicking = async (orderId: number, requestId: bigint) => {
    await db.picking_order.update({ where: { picking_order_id: orderId }, data: { whole_lot: false } });
    await db.material_issue_request.update({ where: { material_issue_request_id: requestId }, data: { whole_lot: false } });
  };
  const issueLine = async (orderId: number, wh: bigint, line: Awaited<ReturnType<WholeLotFixture['lines']>>[number], qty: number) => {
    const now = new Date().toISOString();
    const made = await app.get(GoodsIssueService).create({
      issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: orderId, sourceWarehouseId: Number(wh),
      issuedAt: now, businessDate: fx.today, occurredAt: now, postImmediately: true,
      lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: qty, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
    }, Number(fx.ids.user), (work) => db.$transaction(work));
    return BigInt(made.detail.goodsIssue.goodsIssueId);
  };
  const pickLine = (orderId: number, lineId: bigint, pickedQty: number, expectedPickedQty: number, lotId: bigint) =>
    app.get(PickingPickService).pick(orderId, Number(lineId), { pickedQty, expectedPickedQty, lotId: Number(lotId), businessDate: fx.today, occurredAt: new Date().toISOString() },
      { workerNo: fx.pda.workerNo, appUserId: Number(fx.ids.user) });

  it('통째 출고를 취소한 뒤 집기를 취소하고 다른 LOT 을 집어 완료한다', async () => {
    const scene = await fx.scene();
    const wrong = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, wrong.lotNo).expect(200);
    await cancelIssue(await completeWhole(mine.orderId));
    await fx.unpickLot(mine.orderId, wrong.lotId).expect(200);
    const right = await fx.lot(scene.l1, 'X', 100, '2026-10-02T00:00:00Z');
    await fx.pickLot(mine.orderId, right.lotNo).expect(200);
    const again = await completeWhole(mine.orderId);
    const lines = await db.goods_issue_line.findMany({ where: { goods_issue_id: again } });
    expect(lines.map((line) => line.lot_id)).toEqual([right.lotId]);
    expect((await db.picking_order.findUniqueOrThrow({ where: { picking_order_id: mine.orderId } })).status_code).toBe('POSTED');
  });

  it('출고 취소로 돌아온 추천 밖 LOT 의 집기를 취소한다', async () => {
    const scene = await fx.scene();
    await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    const other = await fx.lot(scene.l1, 'X', 100, '2026-10-02T00:00:00Z');
    await fx.pickLot(mine.orderId, other.lotNo).expect(200);
    await cancelIssue(await completeWhole(mine.orderId));
    await fx.unpickLot(mine.orderId, other.lotId).expect(200);
    expect((await fx.balance(other.lotId)).reduce((sum, row) => sum + row.picked_qty.toNumber(), 0)).toBe(0);
  });

  it.each([
    ['취소', 'CANCELLED', cancelWorkOrder],
    ['마감', 'CLOSED', closeWorkOrder],
  ])('W/O 를 %s한 뒤 출고를 취소하면 재고만 돌아오고, 요청·지시서는 다시 열리지 않으며 피킹도 풀린다', async (_, ended, endWorkOrder) => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    const issueId = await completeWhole(mine.orderId);
    await endWorkOrder(BigInt(mine.workOrderId));
    expect((await db.work_order.findUniqueOrThrow({ where: { work_order_id: mine.workOrderId } })).status_code).toBe(ended);
    await cancelIssue(issueId);
    const requestRow = await db.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: mine.request.material_issue_request_id }, include: { material_issue_request_line: true },
    });
    expect(requestRow.status_code).toBe('POSTED');
    expect(requestRow.material_issue_request_line[0].issued_qty.toNumber()).toBe(0);
    expect((await db.picking_order.findUniqueOrThrow({ where: { picking_order_id: mine.orderId } })).status_code).toBe('POSTED');
    expect((await fx.balance(lot.lotId)).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(100);
    expect((await fx.balance(lot.lotId)).reduce((sum, row) => sum + row.picked_qty.toNumber(), 0)).toBe(0);
    expect((await fx.lines(mine.orderId)).map((line) => line.picked_qty.toNumber())).toEqual([0]);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(409);
  });

  it('현장에서 수령하고 마감한 W/O 의 출고는 취소를 요청할 수 없고 재고도 그대로다', async () => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    const issueId = await completeWhole(mine.orderId);
    const issue = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId }, include: { goods_issue_line: true } });
    const now = new Date().toISOString();
    await fx.as(fx.http().post('/api/logistics/shopfloor-receipts').set('Idempotency-Key', randomUUID()), fx.pda).send({
      goodsIssueId: Number(issueId), workOrderId: Number(mine.workOrderId), receivedAt: now, businessDate: fx.today, occurredAt: now,
      lines: issue.goods_issue_line.map((line) => ({
        goodsIssueLineId: Number(line.goods_issue_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id),
        issuedQty: line.issue_qty.toNumber(), receivedQty: line.issue_qty.toNumber(), uomId: Number(line.uom_id),
      })),
    }).expect(201);
    await closeWorkOrder(BigInt(mine.workOrderId));
    const before = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    await expect(app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', issueId, before.version_no, '취소', Number(fx.ids.user)))
      .rejects.toMatchObject({ response: { errors: [{ code: 'STATE_LOCKED' }] } });
    expect((await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } })).status_code).toBe('POSTED');
    expect((await fx.balance(lot.lotId)).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(0);
  });

  it('두 줄 중 하나만 출고 취소한 W/O 도 취소된다', async () => {
    const scene = await fx.scene();
    const a = await fx.lot(scene.l1, 'X', 50, '2026-10-01T00:00:00Z');
    const b = await fx.lot(scene.l1, 'X', 50, '2026-10-02T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, a.lotNo).expect(200);
    await fx.pickLot(mine.orderId, b.lotNo).expect(200);
    await asLinePicking(mine.orderId, mine.request.material_issue_request_id);
    const [first, second] = await fx.lines(mine.orderId);
    const cancelled = await issueLine(mine.orderId, scene.wh, first, 50);
    await issueLine(mine.orderId, scene.wh, second, 50);
    await cancelIssue(cancelled);
    await cancelWorkOrder(BigInt(mine.workOrderId));
    const requestRow = await db.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: mine.request.material_issue_request_id } });
    expect(requestRow.close_reason_code).toBe('WO_CANCELLED');
    expect((await fx.lines(mine.orderId)).map((line) => line.picking_line_id)).toEqual([second.picking_line_id]);
  });

  it('일반 출고를 취소한 줄을 내려놓고 같은 품목의 다른 LOT 을 집는다', async () => {
    const scene = await fx.scene();
    const wrong = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, wrong.lotNo).expect(200);
    await asLinePicking(mine.orderId, mine.request.material_issue_request_id);
    const [line] = await fx.lines(mine.orderId);
    await cancelIssue(await issueLine(mine.orderId, scene.wh, line, 100));
    const right = await fx.lot(scene.l1, 'X', 100, '2026-10-02T00:00:00Z');
    await fx.as(fx.http().post(`/api/logistics/picking-orders/${mine.orderId}/lines/${line.picking_line_id}:unpick-lots`).set('Idempotency-Key', randomUUID()), fx.pda)
      .send({ lotIds: [Number(wrong.lotId)], businessDate: fx.today, occurredAt: new Date().toISOString() }).expect(200);
    await pickLine(mine.orderId, line.picking_line_id, 100, 0, right.lotId);
    expect((await fx.lines(mine.orderId)).map((row) => [row.lot_id, row.picked_qty.toNumber()])).toEqual([[right.lotId, 100]]);
  });

  it('다른 LOT 피킹과 출고 취소가 겹쳐도 교착하지 않고 차례로 끝난다', async () => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    await asLinePicking(mine.orderId, mine.request.material_issue_request_id);
    const [line] = await fx.lines(mine.orderId);
    const issueId = await issueLine(mine.orderId, scene.wh, line, 40);
    await db.picking_line.update({ where: { picking_line_id: line.picking_line_id }, data: { planned_qty: 110 } });
    const other = await fx.lot(scene.l1, 'X', 10, '2026-10-02T00:00:00Z');
    // 피킹이 라인을 잡은 뒤 새 라인을 넣기 전에 취소가 들어오게 새 라인 INSERT 를 늦춘다.
    await db.$executeRawUnsafe(`CREATE FUNCTION public.e2e_slow_picking_line() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER e2e_slow_picking_line BEFORE INSERT ON logistics.picking_line FOR EACH ROW WHEN (NEW.lot_id = ${other.lotId}) EXECUTE FUNCTION public.e2e_slow_picking_line()`);
    try {
      const picking = pickLine(mine.orderId, line.picking_line_id, 110, 100, other.lotId);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const settled = await Promise.allSettled([picking, cancelIssue(issueId)]);
      expect(settled.map((row) => row.status)).toEqual(['fulfilled', 'fulfilled']);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER e2e_slow_picking_line ON logistics.picking_line');
      await db.$executeRawUnsafe('DROP FUNCTION public.e2e_slow_picking_line()');
    }
    const lines = await fx.lines(mine.orderId);
    expect(lines.reduce((sum, row) => sum + row.picked_qty.toNumber(), 0)).toBe(110);
    expect(new Set(lines.map((row) => row.line_no)).size).toBe(3);
  });

  it('출고 때 ERP 로 보낸 W/O 는 그 출고를 취소해도 보낸 W/O 로 남는다', async () => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    const issueId = await completeWhole(mine.orderId);
    const ledger = await db.inventory_transaction.findFirstOrThrow({ where: { source_document_type_code: 'GOODS_ISSUE', source_document_id: issueId } });
    const message = await db.integration_message.findFirstOrThrow({ where: { message_key: outboxMessageKey(IF_OTHER_ISSUE, String(ledger.inventory_transaction_id)) } });
    await new OutboundRows(db).reserve(message.integration_message_id, [{ table: OTHER_ISSUE, values: {
      PLANT_CD: 'PL11', OTHRER_ISSUE_NO: `MI${message.integration_message_id}-1`, ITEM_CD: 'X', MOVE_TYPE: '', SL_CD: 'G', LOT_NO: '', LOT_SUB_NO: 0,
      ISSUE_DT: '2026-11-30 07:10:00', ISSUE_QTY: '100', PRODT_ORDER_NO: 'PO-X', COST_CD: null, REMARK: 'sent per issue', ERP_MOV_TYPE: 'I01',
    } }], () => 0);
    const workOrderId = BigInt(mine.workOrderId);
    expect((await sentPerIssue(db, [workOrderId])).has(workOrderId)).toBe(true);
    await cancelIssue(issueId);
    expect((await sentPerIssue(db, [workOrderId])).has(workOrderId)).toBe(true);
  });
});
