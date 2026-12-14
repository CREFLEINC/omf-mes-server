/**
 * 재고 들어오면 피킹 다시(W/O 배포 자재 부족 개편 ⑤ · 사용자 결정 2026-12-09).
 *
 * 소요 전량 요청인데 생산 창고에 일부만 있으면 첫 지시서는 있는 만큼만 나간다. 보충을 수령하면 남은 양으로 지시서를
 * 한 장 더 내고, 그 지시서는 요청 − 앞 지시서가 집은 양만 맡는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WRP${randomUUID().slice(0, 6)}`;
const ARRIVALS = '/api/logistics/replenishment-requests/arrivals';

describe('통째 지시서 — 재고 들어오면 피킹 다시 (e2e)', () => {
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

  async function finish(orderId: number) {
    const preview = await fx.preview(orderId).expect(200);
    await fx.complete(orderId, { token: preview.body.token, confirmUnpicked: true }).expect(200);
    return preview.body;
  }

  /** 자재 창고 → 생산 창고 보충 20 을 출고하고 웹에서 수령한다. */
  async function replenishAndReceive(productionWarehouseId: bigint, materialWarehouseId: bigint): Promise<void> {
    await fx.manage(productionWarehouseId, 'X', materialWarehouseId);
    const made = await fx.create({ productionWarehouseId, lines: [{ item: 'X', qty: 20, source: materialWarehouseId }] }).expect(201);
    const requestId = BigInt(made.body.requests[0].materialIssueRequestId);
    await fx.pick(requestId, 20);
    const goodsIssueId = (await fx.issue(requestId, 20)).body.goodsIssue.goodsIssueId as number;
    const lines = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId }, orderBy: { line_no: 'asc' } });
    const now = new Date().toISOString();
    await fx.http()
      .post(`${ARRIVALS}/${goodsIssueId}:receive`)
      .set('Cookie', fx.replenishmentCookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        businessDate: fx.today, receivedAt: now, occurredAt: now,
        lines: lines.map((l) => ({
          goodsIssueLineId: Number(l.goods_issue_line_id), itemId: Number(l.item_id), lotId: Number(l.lot_id),
          issuedQty: l.issue_qty.toNumber(), receivedQty: l.issue_qty.toNumber(), uomId: Number(l.uom_id),
        })),
      })
      .expect(201);
  }

  const alerts = (orderId: number) => prisma.notification_event.count({
    where: { event_type_code: 'MATERIAL_PICKING_REQUESTED', aggregate_type_code: 'PICKING_ORDER', aggregate_id: BigInt(orderId) },
  });
  const stocked = async (orderId: number) => (await fx.detail(orderId).expect(200)).body.pickingOrder.stockAvailable as boolean;
  const sorted = async (requestId: bigint) => (await fx.pickings(requestId)).sort((x, y) => (x.picking_order_id < y.picking_order_id ? -1 : 1));

  it('있는 만큼(30)만 나가면 남은 20 을 맡는 지시서가 재고 없이 바로 생기고, 보충 20 을 수령하면 그 지시서에 알림이 간다 — 출고하면 요청 완료', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 30);
    const material = await fx.warehouse(fx.ids.p1, `${s.code}-MAT`);
    await fx.lot(material, 'X', 100);
    const released = await fx.released(s.lineId, 'X50');
    const requestId = released.request.material_issue_request_id;
    expect(await alerts(released.orderId)).toBe(1);

    // 생산 창고에 30 뿐 — 출고하면 요청은 30/50 으로 열려 있고, 남은 양을 맡는 지시서가 곧바로 생긴다(품목 단위 피킹 1단계 ③).
    await finish(released.orderId);
    expect((await fx.requests(released.workOrderId))[0]).toMatchObject({ status_code: 'REGISTERED' });
    const orders = await sorted(requestId);
    expect(orders.map((o) => [o.status_code, o.picking_line.length])).toEqual([['POSTED', 1], ['REGISTERED', 0]]);
    const second = Number(orders[1].picking_order_id);
    expect([await stocked(second), await alerts(second)]).toEqual([false, 0]);

    await replenishAndReceive(s.wh, material.warehouseId);

    // 새 지시서는 없다 — 열린 지시서가 집을 수 있게 되고 담당에게 알림이 간다(지시서마다 한 번).
    expect((await sorted(requestId)).map((o) => Number(o.picking_order_id))).toEqual([released.orderId, second]);
    expect([await stocked(second), await alerts(second)]).toEqual([true, 1]);
    // 두 번째 지시서는 요청 50 − 앞에서 집은 30 = 20 만 맡는다.
    const preview = await finish(second);
    expect(preview.items).toEqual([expect.objectContaining({ itemId: Number(fx.items.X), requestedQty: 20, issueQty: 20, shortageQty: 0 })]);
    const [after] = await fx.requests(released.workOrderId);
    expect(after.status_code).toBe('POSTED');
    expect(after.material_issue_request_line.map((l) => l.issued_qty.toNumber())).toEqual([50]);
  });

  it('같은 LOT 을 두 W/O 가 볼 때 먼저 찍은 쪽이 가져가고, 다른 쪽 지시서는 그대로 열려 보충이 들어오면 바로 집을 수 있다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 30);
    const material = await fx.warehouse(fx.ids.p1, `${s.code}-MAT`);
    await fx.lot(material, 'X', 100);
    const first = await fx.released(s.lineId, 'X50');
    const second = await fx.released(await fx.lineBeside(s.lineId), 'X50');
    await fx.pickLot(second.orderId, a.lotNo).expect(200);
    await finish(second.orderId);
    const firstRequest = first.request.material_issue_request_id;
    // 12-13 점검 S-3 — 사라진 LOT 을 가리키는 지시서가 없다. 내 지시서는 열린 채 집을 재고만 없다.
    expect((await sorted(firstRequest)).map((o) => [Number(o.picking_order_id), o.status_code])).toEqual([[first.orderId, 'REGISTERED']]);
    expect(await stocked(first.orderId)).toBe(false);

    await replenishAndReceive(s.wh, material.warehouseId);

    expect((await sorted(firstRequest)).map((o) => [Number(o.picking_order_id), o.status_code])).toEqual([[first.orderId, 'REGISTERED']]);
    expect(await stocked(first.orderId)).toBe(true);
    const preview = await finish(first.orderId);
    expect(preview.items).toEqual([expect.objectContaining({ requestedQty: 50, issueQty: 20, shortageQty: 30 })]);
  });

  it('열린 지시서가 있으면 수령해도 새 지시서를 내지 않는다', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 30);
    const material = await fx.warehouse(fx.ids.p1, `${s.code}-MAT`);
    await fx.lot(material, 'X', 100);
    const released = await fx.released(s.lineId, 'X50');

    await replenishAndReceive(s.wh, material.warehouseId);

    expect((await fx.pickings(released.request.material_issue_request_id)).map((o) => o.status_code)).toEqual(['REGISTERED']);
  });
});
