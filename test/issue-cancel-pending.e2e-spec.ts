/** 출고 취소를 요청만 한 동안 — 취소가 끝나기 전까지 그 출고는 나간 것으로 센다(사용자 결정 2026-12-20). */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { GoodsIssueService } from '../src/logistics/goods-issue/goods-issue.service';
import { DocumentCancelService } from '../src/logistics/document-progress/document-cancel.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { WholeLotFixture } from './support/whole-lot-fixture';

describe('출고 취소 대기 중 (e2e)', () => {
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
    fx = new WholeLotFixture(app, db, `CP${randomUUID().slice(0, 6)}`);
    await fx.setup();
    cancelRouteId = await seedRouteIfAbsent(db, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
  }, 120_000);
  afterAll(async () => {
    await removeRoute(db, cancelRouteId);
    await app.close();
  });

  /** LOT 100 을 줄 단위로 집은 지시서. 같은 자리에 다른 지시서가 집어 둔 50 이 더 있다 — 잔액만으로는 초과 출고가 안 막힌다. */
  async function picked() {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100);
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    await db.picking_order.update({ where: { picking_order_id: mine.orderId }, data: { whole_lot: false } });
    await db.material_issue_request.update({ where: { material_issue_request_id: mine.request.material_issue_request_id }, data: { whole_lot: false } });
    await db.inventory_balance.updateMany({ where: { lot_id: lot.lotId }, data: { on_hand_qty: { increment: 50 }, picked_qty: { increment: 50 } } });
    const [line] = await fx.lines(mine.orderId);
    const issue = (qty: number, postImmediately = true) => {
      const now = new Date().toISOString();
      return app.get(GoodsIssueService).create({
        issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: mine.orderId, sourceWarehouseId: Number(scene.wh),
        issuedAt: now, businessDate: fx.today, occurredAt: now, postImmediately,
        lines: [{ pickingLineId: Number(line.picking_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), issueQty: qty, uomId: Number(line.uom_id), sourceLocationId: Number(line.location_id) }],
      }, Number(fx.ids.user), (work) => db.$transaction(work)).then((made) => BigInt(made.detail.goodsIssue.goodsIssueId));
    };
    return { ...mine, issue, requestId: mine.request.material_issue_request_id };
  }
  const requestCancel = async (issueId: bigint) => {
    const { version_no } = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', issueId, version_no, '취소', Number(fx.ids.user));
  };
  const get = async (path: string) => (await fx.http().get(`/api/logistics/${path}`).set('Cookie', fx.cookie).expect(200)).body;

  it('집은 양에서 취소 대기 중인 출고를 빼고 남은 만큼만 다시 출고한다 — 다 나가면 지시서가 닫힌다', async () => {
    const { issue, orderId, workOrderId } = await picked();
    await requestCancel(await issue(40));

    await expect(issue(61)).rejects.toMatchObject({ response: { errors: [{ field: 'lines[0].issueQty', code: 'RANGE' }] } });
    expect((await get(`picking-orders/${orderId}`)).lines[0]).toMatchObject({ pickedQty: 100, issuedQty: 40 });
    expect((await get(`material-issue-requests/shortage?workOrderId=${workOrderId}`)).items[0]).toMatchObject({ issuedQty: 40, shortageQty: 60 });

    await issue(60);
    expect((await db.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } })).status_code).toBe('POSTED');
  });

  it('전기하지 않은 출고는 취소를 요청해도 나간 것으로 세지 않는다', async () => {
    const { issue, orderId, workOrderId } = await picked();
    await requestCancel(await issue(40, false));

    expect((await get(`picking-orders/${orderId}`)).lines[0]).toMatchObject({ issuedQty: 0 });
    expect((await get(`material-issue-requests/shortage?workOrderId=${workOrderId}`)).items[0]).toMatchObject({ issuedQty: 0, shortageQty: 100 });
    await issue(100);
  });

  it('통째로 완료한 지시서는 취소 대기 중에도 출고 번호 · 나간 LOT · 출고 완료일을 그대로 보인다', async () => {
    const scene = await fx.scene();
    const lot = await fx.lot(scene.l1, 'X', 100);
    const mine = await fx.released(scene.lineId, 'X50', 2);
    await fx.pickLot(mine.orderId, lot.lotNo).expect(200);
    const { token } = (await fx.preview(mine.orderId).expect(200)).body;
    const issueId = BigInt((await fx.complete(mine.orderId, { token }).expect(200)).body.goodsIssueId);
    const path = `material-issue-requests/${mine.request.material_issue_request_id}`;
    const before = [await get(path), await get(`picking-orders/${mine.orderId}`)];
    expect(JSON.stringify(before)).toContain('"issued":true');

    await requestCancel(issueId);

    const { goods_issue_no } = await db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    const after = [await get(path), await get(`picking-orders/${mine.orderId}`)];
    expect(after[1].completion.goodsIssueNo).toBe(goods_issue_no);
    expect(after).toEqual(before);
  });
});
