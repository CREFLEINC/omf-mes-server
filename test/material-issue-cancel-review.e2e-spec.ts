/** 출고 취소의 원천 복원 및 실제 반환 LOT 재피킹 회귀. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { GoodsIssueService } from '../src/logistics/goods-issue/goods-issue.service';
import { DocumentCancelService } from '../src/logistics/document-progress/document-cancel.service';
import { DocumentCancelExecuteService } from '../src/logistics/document-progress/document-cancel-execute.service';
import { seedRoute } from './approval-request.fixture';
import { PickingPickService } from '../src/logistics/picking/picking-pick.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

describe('출고 취소 후 원천 복원', () => {
  let app: INestApplication;
  let db: PrismaService;
  let fx: WholeLotFixture;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    db = app.get(PrismaService);
    fx = new WholeLotFixture(app, db, `CR${randomUUID().slice(0, 6)}`);
    await fx.setup();
    if (!(await db.approval_route.count({ where: { approval_type_code: 'GOODS_ISSUE_CANCEL', business_unit_id: null } }))) await seedRoute(db, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
  });
  afterAll(async () => { await app.close(); });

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
      }, Number(fx.ids.user));
      id = BigInt(res.detail.goodsIssue.goodsIssueId);
      if (otherIssue) await app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId,
        sourceWarehouseId: Number(scene.wh), issuedAt: new Date().toISOString(), businessDate: fx.today, occurredAt: new Date().toISOString(), postImmediately: true,
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: 20, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      }, Number(fx.ids.user));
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
    expect((await fx.lines(mine.orderId)).reduce((sum, line) => sum + line.picked_qty.toNumber(), 0)).toBe(whole || fullPlan ? 0 : 60);
    const parentBalances = await fx.balance(lot.lotId);
    expect(parentBalances.reduce((sum, row) => sum + row.picked_qty.toNumber(), 0)).toBe(whole || fullPlan ? 0 : otherIssue ? 40 : 60);
    const issuedLine = await db.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: id } });
    expect((await fx.balance(issuedLine.lot_id)).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(whole ? 100 : 40);
    expect(order.completed_at).toBeNull();
    if (followup) {
      expect(await db.picking_order.count({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: mine.request.material_issue_request_id, status_code: 'REGISTERED' } })).toBe(1);
    } else if (whole) {
      const preview = (await fx.preview(mine.orderId).expect(200)).body;
      await fx.complete(mine.orderId, { token: preview.token, confirmUnpicked: true }).expect(200);
    } else {
      const returned = (await fx.lines(mine.orderId)).find((line) => line.lot_id === issuedLine.lot_id);
      if (!returned) throw new Error('반환 LOT 피킹 라인 없음');
      expect(returned.picked_qty.toNumber()).toBe(0);
      await app.get(PickingPickService).pick(mine.orderId, Number(returned.picking_line_id), {
        pickedQty: 40, expectedPickedQty: 0, lotId: Number(returned.lot_id), businessDate: fx.today, occurredAt: new Date().toISOString(),
      }, { workerNo: fx.pda.workerNo, appUserId: Number(fx.ids.user) });
      const reissued = await app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId,
        sourceWarehouseId: Number(scene.wh), issuedAt: new Date().toISOString(), businessDate: fx.today, occurredAt: new Date().toISOString(), postImmediately: true,
        lines: [{ pickingLineId: Number(returned.picking_line_id), itemId: Number(returned.item_id), lotId: Number(returned.lot_id), issueQty: 40, uomId: Number(returned.uom_id), sourceLocationId: returned.location_id === null ? 0 : Number(returned.location_id) }],
      }, Number(fx.ids.user));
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

});
