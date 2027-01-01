/**
 * 피처 021 생산 창고 LOT 통째 출고 — 품목 단위 LOT 통째 집기·집기 취소·닫힘 되돌림(omf-all-around#374 · S2).
 * quickstart Q4·Q8~Q12·Q16, US2-1~US2-7, FR-008·FR-018·FR-019·FR-020, I-1·I-5, K-2.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { Scene, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLP${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 집기·집기 취소 (e2e)', () => {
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

  /** Q1 준비 — A 100(L1)·B 100(L2) 추천, 추천 밖 C 80(L1, 나중 입고), 요청 150. */
  async function q1(): Promise<{ s: Scene; a: { lotId: bigint; lotNo: string }; b: { lotId: bigint; lotNo: string }; c: { lotId: bigint; lotNo: string }; orderId: number; requestId: bigint; workOrderId: bigint }> {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    const b = await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');
    const c = await fx.lot(s.l1, 'X', 80, '2026-10-03T00:00:00Z');
    const released = await fx.released(s.lineId, 'X50', 3);
    return { s, a, b, c, orderId: released.orderId, requestId: released.request.material_issue_request_id, workOrderId: released.workOrderId };
  }
  const picked = async (lotId: bigint) => (await fx.balance(lotId)).reduce((sum, row) => sum + row.picked_qty.toNumber(), 0);
  const item = (body: { items: { requestedQty: number }[] }) => body.items[0];

  it('Q4·US2-1·US2-2 A → C 집기 — C 는 추천 밖 새 줄, 집을 양 −30, 출고 예정 180 · 초과 30', async () => {
    const { a, c, orderId } = await q1();
    const first = await fx.pickLot(orderId, a.lotNo).expect(200);
    expect(first.body.alreadyPicked).toBe(false);
    expect(item(first.body)).toMatchObject({ requestedQty: 150, pickedQty: 100, remainingQty: 50, plannedIssueQty: 100, fullyPicked: false });

    const second = await fx.pickLot(orderId, c.lotNo).expect(200);
    expect(item(second.body)).toMatchObject({ pickedQty: 180, remainingQty: -30, plannedIssueQty: 180, excessQty: 30, fullyPicked: true });
    const cLine = second.body.lines.find((line: { lotNo: string }) => line.lotNo === c.lotNo);
    expect(cLine).toMatchObject({ recommended: false, plannedQty: 80, pickedQty: 80, pickSequenceRank: null });
    expect([await picked(a.lotId), await picked(c.lotId)]).toEqual([100, 80]);
    // FR-008 — 집은 LOT 은 잡아 둔다(가용 0): 이동·조정·다른 출고·다른 지시서 배정이 가져가지 못한다. 창고 재고는 그대로.
    const [row] = await fx.balance(a.lotId);
    expect([row.on_hand_qty.toNumber(), row.available_qty?.toNumber()]).toEqual([100, 0]);
  });

  it('⭐ 집기·집기 취소 — 저장이 실패하면 그대로이고, 같은 키로 다시 보내면 한 번만 처리한다', async () => {
    const { a, orderId } = await q1();
    const [pickKey, unpickKey, occurredAt] = [randomUUID(), randomUUID(), new Date().toISOString()];
    await expectOnceAfterFailure(prisma, () => fx.pickLot(orderId, a.lotNo).set('Idempotency-Key', pickKey).send({ occurredAt }), 200, () => picked(a.lotId));
    await expectOnceAfterFailure(prisma, () => fx.unpickLot(orderId, a.lotId).set('Idempotency-Key', unpickKey), 200, () => picked(a.lotId));
    expect(await picked(a.lotId)).toBe(0);
  });

  it('US2-2 같은 LOT 이 위치 둘이면 위치마다 줄 — 스캔 한 번으로 전량', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 100);
    const d = await fx.lot(s.l1, 'X', 30, '2026-10-05T00:00:00Z');
    await fx.more(d.lotId, s.l2, 'X', 20);
    const { orderId } = await fx.released(s.lineId, 'X70');
    const res = await fx.pickLot(orderId, d.lotNo).expect(200);
    const lines = res.body.lines.filter((line: { lotNo: string }) => line.lotNo === d.lotNo);
    expect(lines.map((line: { locationId: number; pickedQty: number; recommended: boolean }) => [line.locationId, line.pickedQty, line.recommended]))
      .toEqual([[Number(s.l1.locationId), 30, false], [Number(s.l2.locationId), 20, false]]);
  });

  it('Q8·US2-3 집을 양이 0 이하면 NO_REMAINING_NEED', async () => {
    const { s, a, c, orderId } = await q1();
    const d = await fx.lot(s.l2, 'X', 10, '2026-10-04T00:00:00Z');
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, c.lotNo).expect(200);
    const res = await fx.pickLot(orderId, d.lotNo).expect(409);
    expect(res.body).toMatchObject({ code: 'NO_REMAINING_NEED', message: '이 자재는 더 집을 양이 없습니다.' });
    expect(await picked(d.lotId)).toBe(0);
  });

  it('이미 출고한 LOT 은 출고 전표와 피킹 지시 번호를 돌려준다', async () => {
    const { a, b, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, b.lotNo).expect(200);
    const preview = await fx.preview(orderId).expect(200);
    const { body } = await fx.complete(orderId, { token: preview.body.token }).expect(200);
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: BigInt(orderId) } });
    const { issue_request_no: issueRequestNo } = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: order.source_document_id } });
    const next = await q1();
    expect((await fx.pickLot(next.orderId, a.lotNo).expect(409)).body).toMatchObject({
      code: 'NOT_IN_WAREHOUSE',
      meta: { whereCode: 'ISSUED', goodsIssueNo: body.goodsIssueNo, pickingOrderNo: order.picking_order_no, issueRequestNo },
    });
  });

  it('출고 이력 없이 잔량이 0이면 NO_STOCK 만 돌려준다', async () => {
    const { s, orderId } = await q1();
    // LOT 처음 수량은 0 이 될 수 없다(ck_lot_initial_qty) — 다른 창고에 만든 뒤 보유 재고만 지운다.
    const empty = await fx.lot(s.other, 'X', 10);
    await prisma.inventory_balance.deleteMany({ where: { lot_id: empty.lotId } });
    const { body } = await fx.pickLot(orderId, empty.lotNo).expect(409);
    expect(body.code).toBe('NOT_IN_WAREHOUSE');
    expect(body.meta).toEqual({ whereCode: 'NO_STOCK' });
  });

  it('Q9·US2-4·US2-5 ITEM_NOT_REQUIRED · NOT_IN_WAREHOUSE · LOT_NOT_PICKABLE(보류·불량·대기·폐기) · 없는 LOT 400', async () => {
    const { s, orderId } = await q1();
    const y = await fx.lot(s.l1, 'Y', 10);
    expect((await fx.pickLot(orderId, y.lotNo).expect(409)).body.code).toBe('ITEM_NOT_REQUIRED');
    const away = await fx.lot(s.other, 'X', 10);
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: s.other.warehouseId } });
    expect((await fx.pickLot(orderId, away.lotNo).expect(409)).body).toMatchObject({
      code: 'NOT_IN_WAREHOUSE',
      meta: { whereCode: 'OTHER_WAREHOUSE', warehouseCode: warehouse.warehouse_code, warehouseName: warehouse.warehouse_name },
    });

    const held = await fx.lot(s.l1, 'X', 10, '2026-10-06T00:00:00Z');
    await prisma.lot_hold.create({ data: { lot_id: held.lotId, reason_code: 'OTHER', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });
    expect((await fx.pickLot(orderId, held.lotNo).expect(409)).body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'HELD' } });
    for (const [status, reason] of [['DEFECTIVE', 'DEFECTIVE'], ['INSPECTION_PENDING', 'PENDING'], ['SCRAPPED', 'SCRAPPED']]) {
      const lot = await fx.lot(s.l1, 'X', 10, '2026-10-06T00:00:00Z');
      await prisma.lot.update({ where: { lot_id: lot.lotId }, data: { status_code: status } });
      expect((await fx.pickLot(orderId, lot.lotNo).expect(409)).body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: reason } });
    }
    // PDA 「실재고 부족」으로 모두 묶인 LOT 은 「재고 없음」이 아니라 적힌 위치를 알린다(사용자 승인 2027-01-01).
    const missing = await fx.lot(s.l1, 'X', 10, '2026-10-06T00:00:00Z');
    await prisma.inventory_balance.updateMany({ where: { lot_id: missing.lotId }, data: { blocked_qty: 10 } });
    expect((await fx.pickLot(orderId, missing.lotNo).expect(409)).body).toMatchObject({
      code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'SHORTAGE_RECORDED', locations: [{ locationId: Number(s.l1.locationId), shortageQty: 10 }] },
    });
    expect((await fx.pickLot(orderId, `${PREFIX}-NOPE`).expect(400)).body.errors[0]).toMatchObject({ field: 'lotNo', code: 'INVALID' });
  });

  it('Q10·I-1 다른 지시서가 집은 LOT 은 LOT_PICKED_ELSEWHERE(문구는 그 출고 요청 번호) — 동시 집기도 하나만', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    const x = await fx.released(s.lineId, 'X20');
    const y = await fx.released(await fx.lineBeside(s.lineId), 'X20');
    const results = await Promise.all([fx.pickLot(x.orderId, a.lotNo), fx.pickLot(y.orderId, a.lotNo)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results[0].status === 200 ? x : y;
    const loser = results.find((r) => r.status === 409);
    const { issue_request_no: issueRequestNo } = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: winner.order.source_document_id } });
    expect(loser?.body).toMatchObject({
      code: 'LOT_PICKED_ELSEWHERE', message: `다른 지시서에서 집은 LOT 입니다(${issueRequestNo}).`,
      meta: { pickingOrderNo: winner.order.picking_order_no, issueRequestNo },
    });
    expect(await picked(a.lotId)).toBe(100);
  });

  it('US2-6 같은 LOT 을 다시 스캔하면 alreadyPicked — 두 번 세지 않는다', async () => {
    const { a, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const again = await fx.pickLot(orderId, a.lotNo).expect(200);
    expect(again.body.alreadyPicked).toBe(true);
    expect(item(again.body)).toMatchObject({ pickedQty: 100 });
    expect(await picked(a.lotId)).toBe(100);
  });

  it('경계 — 같은 LOT 의 불량분(집을 수 없는 행)은 창고에 남는다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    await prisma.inventory_balance.create({ data: {
      legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, warehouse_id: s.wh, location_id: s.l2.locationId,
      item_id: fx.items.X, lot_id: a.lotId, quality_status_code: 'DEFECTIVE', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 20, uom_id: fx.ids.uom,
    } });
    const { orderId } = await fx.released(s.lineId, 'X20');
    const res = await fx.pickLot(orderId, a.lotNo).expect(200);
    expect(item(res.body)).toMatchObject({ pickedQty: 100 });
    const rows = await fx.balance(a.lotId);
    expect(rows.map((row) => [row.quality_status_code, row.on_hand_qty.toNumber(), row.picked_qty.toNumber()])).toEqual([['NORMAL', 100, 100], ['DEFECTIVE', 20, 0]]);
  });

  it('Q11·Q12·US2-7 집기 취소 — 그 LOT 줄을 지우고 잔액 되돌림 · 모두 취소하면 줄 없는 피킹 0건', async () => {
    const { a, c, orderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, c.lotNo).expect(200);

    const afterC = await fx.unpickLot(orderId, c.lotId).expect(200);
    expect(afterC.body.lines.some((line: { lotNo: string }) => line.lotNo === c.lotNo)).toBe(false);
    expect(item(afterC.body)).toMatchObject({ pickedQty: 100, remainingQty: 50 });
    expect(await picked(c.lotId)).toBe(0);
    expect((await fx.unpickLot(orderId, c.lotId).expect(409)).body.code).toBe('LOT_NOT_PICKED');

    const none = await fx.unpickLot(orderId, a.lotId).expect(200);
    expect(none.body.lines).toEqual([]);
    expect(item(none.body)).toMatchObject({ pickedQty: 0, remainingQty: 150, plannedIssueQty: 200 });
    expect(await picked(a.lotId)).toBe(0);
  });

  it('FR-019·FR-020 M-01-16 없는 계정(M-01-08 만)·관리웹 계정은 403, POP 단말은 401 — M-01-16 계정은 된다', async () => {
    const { a, orderId } = await q1();
    const m0108 = await fx.account('M8', ['M-01-08']);
    const web = await fx.account('W11', ['W-02-11']);
    const m0116 = await fx.account('M16', ['M-01-16']);
    const pop = await fx.terminal('POP');
    for (const caller of [m0108, web]) {
      await fx.pickLot(orderId, a.lotNo, caller).expect(403);
      await fx.unpickLot(orderId, a.lotId, caller).expect(403);
    }
    await fx.pickLot(orderId, a.lotNo, pop).expect(401);
    await fx.pickLot(orderId, a.lotNo, m0116).expect(200);
    // 목록은 M-01-08·M-01-16 이 함께 쓴다(질의 wholeLot 으로 나뉜다).
    await fx.orders({ wholeLot: 'true' }, m0108).expect(200);
  });

  it('Q16·FR-018·I-5 요청 취소 — 집은 A·C 의 집힘을 되돌리고 지시서 취소 · 닫힌 지시서는 집기 409', async () => {
    const { a, c, orderId, requestId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    await fx.pickLot(orderId, c.lotNo).expect(200);
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } });
    await fx.http().post(`/api/logistics/material-issue-requests/${requestId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ versionNo: row.version_no }).expect(200);
    expect([await picked(a.lotId), await picked(c.lotId)]).toEqual([0, 0]);
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } });
    expect(order.status_code).toBe('CANCELLED');
    expect((await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } })).status_code).toBe('CANCELLED');
    expect((await fx.pickLot(orderId, a.lotNo).expect(409)).body.code).toBe('STATE_LOCKED');
  });

  it('Q16·FR-018 W/O 취소 — 집은 양을 되돌리고 출고 없는 요청·지시서는 취소', async () => {
    const { a, orderId, requestId, workOrderId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const wo = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    await fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(wo.version_no)).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);
    expect(await picked(a.lotId)).toBe(0);
    expect((await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } })).status_code).toBe('CANCELLED');
    expect((await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } })).status_code).toBe('CANCELLED');
  });

  it('K-2 집은 양이 있는 통째 지시서의 수량 수정은 409 STATE_LOCKED — 모두 집기 취소하면 고쳐진다', async () => {
    const { a, orderId, requestId } = await q1();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const put = async () => {
      const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId }, include: { material_issue_request_line: true } });
      return fx.http().put(`/api/logistics/material-issue-requests/${requestId}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
        .send({ versionNo: row.version_no, lines: [{ materialIssueRequestLineId: Number(row.material_issue_request_line[0].material_issue_request_line_id), requestedQty: 120 }] });
    };
    const refused = await put();
    expect(refused.status).toBe(409);
    expect(refused.body.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });
    await fx.unpickLot(orderId, a.lotId).expect(200);
    expect((await put()).status).toBe(200);
  });
});
