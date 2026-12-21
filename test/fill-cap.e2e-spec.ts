/**
 * 채움 상한(결함 8 · 사용자 결정 2026-12-21) — 채움은 그 품목의 지금 모자란 양까지만, 정상 LOT 으로만 받는다.
 * 품목 Q(스캔 미사용 · B 개당 1) — B 90 출고, 실적 100 → B 모자람 10.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const BLOCKED = '불량·보류·검사 대기 중인 LOT 으로는 채울 수 없습니다. 정상 LOT 을 고르세요.';
const AT = (hour: number, minute = 0) => `2026-12-21T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
type Lot = { lotId: bigint };

describe('채움 상한 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FILLCAP');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const fill = (workOrderId: bigint, lot: Lot, qty: number, extra: Record<string, unknown> = {}) =>
    adjust(workOrderId, { kind: 'FILL', lotId: Number(lot.lotId), qty, ...extra });
  const fills = (workOrderId: bigint) => prisma.work_order_close_adjustment.count({ where: { work_order_id: workOrderId, kind_code: 'FILL', cancelled_at: null } });
  const preview = async (workOrderId: bigint) => {
    const response = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(response.body)).toBe(true);
    return response.body as { materials: { judgement: string; diffQty: number | null }[]; adjustmentPlan: { fills: Record<string, unknown>[] } };
  };
  const judge = (lot: Lot, status: string) => prisma.lot.update({ where: { lot_id: lot.lotId }, data: { status_code: status } });
  const hold = (lot: Lot) => prisma.lot_hold.create({ data: {
    lot_id: lot.lotId, reason_code: 'FOREIGN_MATTER_SUSPECTED', status_code: 'HELD', held_by: fx.wip.ids.userId, held_at: new Date(AT(1)),
  } });
  /** B 를 `issued` 순서대로 출고하고 실적 100 — 모자람 = 100 − 출고 합. */
  async function shortage(issued: number[] = [90]) {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const lots = [];
    for (const [index, qty] of issued.entries()) lots.push(await fx.issuedLot(workOrderId, qty, AT(0, 10 + index), 'B'));
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    return { workOrderId, lots };
  }
  async function stocked(qty: number) {
    const lot = await fx.materialLot('B');
    await fx.stock(lot.lotId, qty);
    return lot;
  }

  it('모자란 양보다 많이 채우면 409 QTY_EXCEEDED(가능 = 모자란 양)이고 재고·기록이 그대로다 — 모자란 양만큼은 채워지고 대조가 맞는다', async () => {
    const { workOrderId } = await shortage();
    const lot = await stocked(100);

    const over = await fill(workOrderId, lot, 60).expect(409);

    expect([over.body.code, over.body.message, over.body.meta]).toEqual(['QTY_EXCEEDED', '모자란 양보다 많이 채울 수 없습니다 (가능 10)', { availableQty: 10 }]);
    expect(await fx.onHand(lot.lotId)).toBe(100);
    expect(await fills(workOrderId)).toBe(0);
    await fill(workOrderId, lot, 10).expect(201);
    expect(await fx.onHand(lot.lotId)).toBe(90);
    expect((await preview(workOrderId)).materials[0]).toMatchObject({ judgement: 'MATCH', diffQty: 0 });
  });

  it('나눠 채우면 앞 채움을 뺀 나머지가 상한이다 — 재고 미확인 채움도 같다', async () => {
    const { workOrderId } = await shortage();
    const lot = await stocked(100);
    await fill(workOrderId, lot, 4).expect(201);

    expect((await fill(workOrderId, lot, 7).expect(409)).body.meta).toEqual({ availableQty: 6 });
    const empty = await fx.materialLot('B');
    expect((await fill(workOrderId, empty, 7, { stockUnconfirmed: true }).expect(409)).body.meta).toEqual({ availableQty: 6 });
    await fill(workOrderId, empty, 6, { stockUnconfirmed: true }).expect(201);
    expect(await fills(workOrderId)).toBe(2);
  });

  it('일괄 등록에서 두 줄 합이 모자란 양을 넘으면 둘째 줄이 409 이고 아무것도 들어가지 않는다', async () => {
    const { workOrderId } = await shortage();
    const lot = await stocked(100);

    const response = await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments:batch`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ items: [{ kind: 'FILL', lotId: Number(lot.lotId), qty: 6 }, { kind: 'FILL', lotId: Number(lot.lotId), qty: 6 }] }).expect(409);

    expect(response.body).toMatchObject({ code: 'QTY_EXCEEDED', meta: { availableQty: 4, itemIndex: 1 } });
    expect(await fills(workOrderId)).toBe(0);
    expect(await fx.onHand(lot.lotId)).toBe(100);
  });

  it('불량·보류·검사 대기 LOT 으로는 채울 수 없고(재고 미확인도) 정상 LOT 으로는 채워진다', async () => {
    const { workOrderId } = await shortage();
    const defective = await stocked(30);
    const held = await stocked(30);
    const pending = await stocked(30);
    await judge(defective, 'DEFECTIVE');
    await hold(held);
    await judge(pending, 'INSPECTION_PENDING');

    for (const lot of [defective, held, pending]) {
      for (const extra of [{}, { stockUnconfirmed: true }]) {
        const { body } = await fill(workOrderId, lot, 5, extra).expect(400);
        expect(body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'STATE_LOCKED', message: BLOCKED })]);
      }
      expect(await fx.onHand(lot.lotId)).toBe(30);
    }
    expect(await fills(workOrderId)).toBe(0);
    await fill(workOrderId, await stocked(30), 5).expect(201);
  });

  it('조정안은 막힌 LOT 에서 채움을 제안하지 않는다 — 정상 LOT 이 없으면 채움 줄이 없다', async () => {
    // 먼저 나간 b1 50, 나중에 나간 b2 30 — 모자람 20 은 허용(10%)을 넘고, 조정안은 늦게 나간 LOT 부터 제안한다.
    const { workOrderId, lots: [b1, b2] } = await shortage([50, 30]);
    await fx.stock(b1.lotId, 20);
    await fx.stock(b2.lotId, 20);
    await judge(b2, 'DEFECTIVE');

    expect((await preview(workOrderId)).adjustmentPlan.fills).toEqual([expect.objectContaining({ lotId: Number(b1.lotId), qty: 20, stockUnconfirmed: false })]);
    await hold(b1);
    expect((await preview(workOrderId)).adjustmentPlan.fills).toEqual([]);
  });
});
