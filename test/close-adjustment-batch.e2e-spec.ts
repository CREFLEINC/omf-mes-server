/**
 * 조정안 한 번에 등록(사용자 결정 2026-12-12 · W/O 마감 재고 조정 개편 ④b) — `POST …/close-adjustments:batch`.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 200 이면 기대 A 200 · 모자람 허용 20(10%)이다.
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
const BATCH = 'POST /production/work-orders/{workOrderId}/close-adjustments:batch';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('조정안 한 번에 등록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'ADJBAT');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  type Lot = { lotId: bigint; itemId: bigint; lotNo: string };
  /** A 100(투입 스캔) · 40(스캔 안 함) · 30(스캔 안 함)을 차례로 출고 · 실적 200 · POP 마감 — 출고 170 이라 모자람 30. 마지막 LOT 에 재고 50. */
  async function shortWorkOrder(): Promise<{ workOrderId: bigint; lots: Lot[] }> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lots: Lot[] = [];
    for (const [index, qty] of [100, 40, 30].entries()) {
      const lot = await fx.issuedLot(workOrderId, qty, AT(0, 10 + index));
      if (index === 0) await fx.consume(workOrderId, lot, qty, AT(1)).expect(201);
      lots.push(lot);
    }
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    await fx.stock(lots[2].lotId, 50);
    return { workOrderId, lots };
  }
  const batch = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments:batch`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const count = (workOrderId: bigint) => prisma.work_order_close_adjustment.count({ where: { work_order_id: workOrderId } });

  it('조정안을 그대로 보내면 채움·투입 확인이 한 번에 등록되고, 미리보기의 막힘과 조정안이 비고 최종 마감된다', async () => {
    const { workOrderId, lots: [, second, third] } = await shortWorkOrder();
    const { adjustmentPlan, blockers } = (await fx.preview(workOrderId).expect(200)).body;
    expect(blockers).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);
    const items = [
      ...adjustmentPlan.fills.map((line: { lotId: number; qty: number }) => ({ kind: 'FILL', lotId: line.lotId, qty: line.qty })),
      ...adjustmentPlan.inputConfirms.map((line: { lotId: number; reason: string }) => ({ kind: 'INPUT_CONFIRM', lotId: line.lotId, reason: line.reason })),
    ];

    const created = await batch(workOrderId, { items }).expect(201);

    expect(contractValidator(CONTRACT, BATCH, 201)(created.body)).toBe(true);
    expect(created.body.items.map((row: { kind: string; lotId: number; qty?: number; stockPosted?: boolean }) => [row.kind, row.lotId, row.qty, row.stockPosted]))
      .toEqual([['FILL', Number(third.lotId), 30, true], ['INPUT_CONFIRM', Number(second.lotId), undefined, undefined]]);
    expect(await fx.onHand(third.lotId)).toBe(20);
    const after = (await fx.preview(workOrderId).expect(200)).body;
    expect([after.blockers, after.adjustmentPlan]).toEqual([[], { fills: [], inputConfirms: [], leftovers: [] }]);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });

  it('한 줄이라도 실패하면 아무것도 등록되지 않고, 몇 번째 줄인지 오류로 알려 준다', async () => {
    const { workOrderId, lots: [, second, third] } = await shortWorkOrder();

    // 둘째 줄 — 첫 줄 채움이 그 LOT 의 투입 상태를 채워 409. 첫 줄의 채움·재고 차감도 남지 않는다.
    const conflict = await batch(workOrderId, { items: [
      { kind: 'FILL', lotId: Number(third.lotId), qty: 30 }, { kind: 'INPUT_CONFIRM', lotId: Number(third.lotId), reason: '스캔 누락' },
    ] }).expect(409);
    expect(conflict.body).toMatchObject({ code: 'ALREADY_CONFIRMED', meta: { itemIndex: 1 } });
    const invalid = await batch(workOrderId, { items: [
      { kind: 'INPUT_CONFIRM', lotId: Number(second.lotId), reason: '스캔 누락' }, { kind: 'FILL', lotId: Number(third.lotId), qty: 0 },
    ] }).expect(400);
    expect(invalid.body.errors[0]).toMatchObject({ field: 'items[1].qty', code: 'INVALID' });
    const stranger = await fx.materialLot();
    const notIssued = await batch(workOrderId, { items: [
      { kind: 'INPUT_CONFIRM', lotId: Number(second.lotId), reason: '스캔 누락' }, { kind: 'INPUT_CONFIRM', lotId: Number(stranger.lotId), reason: '스캔 누락' },
    ] }).expect(400);
    expect(notIssued.body.errors[0]).toMatchObject({ field: 'items[1].lotId', code: 'INVALID' });
    const notShort = await batch(workOrderId, { items: [
      { kind: 'INPUT_CONFIRM', lotId: Number(second.lotId), reason: '스캔 누락' }, { kind: 'FILL', lotId: Number(third.lotId), qty: 30, stockUnconfirmed: true },
      { kind: 'FILL', lotId: Number(third.lotId), qty: 5 },
    ] }).expect(409);
    expect(notShort.body).toMatchObject({ code: 'NOT_SHORT', meta: { itemIndex: 2 } });

    expect(await count(workOrderId)).toBe(0);
    expect(await fx.onHand(third.lotId)).toBe(50);
  });

  it('채움·투입 확인이 아닌 종류는 400 이고, POP 단말은 부를 수 없다(계정 세션이 없어 401)', async () => {
    const { workOrderId, lots: [first] } = await shortWorkOrder();

    await batch(workOrderId, { items: [{ kind: 'SCRAP', lotId: Number(first.lotId), qty: 1, reason: '오염' }] }).expect(400);
    const pop = await fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
    await fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments:batch`).set('Idempotency-Key', randomUUID()), pop)
      .send({ items: [{ kind: 'INPUT_CONFIRM', lotId: Number(first.lotId), reason: '스캔 누락' }] }).expect(401);
    expect(await count(workOrderId)).toBe(0);
  });
});
