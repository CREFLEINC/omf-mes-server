/**
 * 반납 입고 — 실적으로 쓴 양을 뺀 반납 가능 양·기본 입력값·허용 %(사용자 결정 2026-12-10).
 * 품목 X(1공정 · BOM 자재 A 개당 1) — 실적 100 이면 기대 사용량 A 100 이다(최종 마감 대조와 같은 셈).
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
const AT = (hour: number, minute = 0) => `2026-12-10T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const OVER_CONSUMED = (n: number) => `실적으로 쓴 양을 빼고 남은 양보다 많이 반납할 수 없습니다 (반납 가능 ${n})`;

describe('반납 입고 — 실적으로 쓴 양 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'MRC20');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const lookup = (lotNo: string) =>
    fx.http().get('/api/production/material-returns/lot-lookup').query({ lotNo }).set('Cookie', fx.cookie);
  const receive = (lines: { lotId: bigint; returnQty: number }[]) =>
    fx.http().post('/api/production/material-returns').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ businessDate: '2026-12-10', occurredAt: AT(5), lines: lines.map((line) => ({ lotId: Number(line.lotId), returnQty: line.returnQty })) });

  /** X W/O 에 A-LOT 들을 출고하고 실적 `produced` 를 첫 생산 LOT 에 넣는다(투입 스캔 없음 — 반납 여지는 실적만 본다). */
  async function producing(issues: number[], produced: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lots = [];
    for (const [index, qty] of issues.entries()) lots.push(await fx.issuedLot(workOrderId, qty, AT(0, 10 + index)));
    if (produced > 0) await fx.result(workOrderId, slots[0].lot_id, produced, AT(2)).expect(201);
    return { workOrderId, lots };
  }

  it('실적 뒤 LOT 조회가 쓴 양을 뺀 반납 가능 양과 기본 입력값을 낸다 — 120 출고 · 실적 100 이면 20', async () => {
    const wo = await producing([120], 100);
    const response = await lookup(wo.lots[0].lotNo).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/lot-lookup')(response.body)).toBe(true);
    expect([response.body.returnableQty, response.body.suggestedQty]).toEqual([20, 20]);
  });

  it('실적 전에는 쓴 양이 없어 출고 전량이다', async () => {
    const wo = await producing([120], 0);
    const response = await lookup(wo.lots[0].lotNo).expect(200);
    expect([response.body.returnableQty, response.body.suggestedQty]).toEqual([120, 120]);
  });

  it('반납 가능을 넘는 반납은 400 RANGE 「실적으로 쓴 양을 빼고…」 — 재고·원장이 그대로다, 남은 양까지는 받는다', async () => {
    const wo = await producing([120], 100);
    const before = await fx.onHand(wo.lots[0].lotId);
    const over = await receive([{ lotId: wo.lots[0].lotId, returnQty: 21 }]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].returnQty', code: 'RANGE', message: OVER_CONSUMED(20) })]);
    expect(await fx.onHand(wo.lots[0].lotId)).toBe(before);
    expect(await prisma.material_return_line.count({ where: { lot_id: wo.lots[0].lotId } })).toBe(0);
    await receive([{ lotId: wo.lots[0].lotId, returnQty: 20 }]).expect(201);
    expect(await fx.onHand(wo.lots[0].lotId)).toBe(before + 20);
  });

  it('한 요청의 같은 품목 두 줄은 품목 남은 양을 앞 줄부터 나눠 쓴다 — 100·100 출고 · 실적 100 이면 합 100 까지', async () => {
    const wo = await producing([100, 100], 100);
    const [a, b] = wo.lots;
    expect((await lookup(a.lotNo).expect(200)).body.returnableQty).toBe(100);
    expect((await lookup(b.lotNo).expect(200)).body.returnableQty).toBe(100);
    const over = await receive([{ lotId: a.lotId, returnQty: 100 }, { lotId: b.lotId, returnQty: 1 }]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({ field: 'lines[1].returnQty', code: 'RANGE', message: OVER_CONSUMED(0) })]);
    await receive([{ lotId: a.lotId, returnQty: 60 }, { lotId: b.lotId, returnQty: 40 }]).expect(201);
    // 품목 여지를 다 썼다 — 두 LOT 모두 남은 양이 없다.
    await lookup(a.lotNo).expect(400);
    await lookup(b.lotNo).expect(400);
  });

  it('동시성 — 같은 W/O · 같은 품목의 다른 LOT 두 요청이 품목 여지 100 을 100 씩 노리면 하나만 201 이다', async () => {
    const wo = await producing([100, 100], 100);
    const statuses = (await Promise.all(wo.lots.map((lot) => receive([{ lotId: lot.lotId, returnQty: 100 }])))).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
  });

  it('W/O 로 찾기 LOT 목록은 같은 셈을 내고, 실적으로 다 쓴 LOT 은 빠진다', async () => {
    const wo = await producing([100], 100);
    const empty = await fx.http().get(`/api/production/material-returns/work-orders/${wo.workOrderId}/lots`).set('Cookie', fx.cookie).expect(200);
    expect(empty.body.items).toEqual([]);
    const half = await producing([150], 100);
    const listed = await fx.http().get(`/api/production/material-returns/work-orders/${half.workOrderId}/lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/work-orders/{workOrderId}/lots')(listed.body)).toBe(true);
    expect(listed.body.items.map((lot: { returnableQty: number; suggestedQty: number }) => [lot.returnableQty, lot.suggestedQty])).toEqual([[50, 50]]);
  });

  it('최종 마감 뒤에는 현장 반납으로 적고 아직 가져오지 않은 양만 받는다 — 귀속 없음 반납도 여지에서 빠져 두 번 받지 않는다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    await fx.consume(workOrderId, lot, 120, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 20 }).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    const returned = await receive([{ lotId: lot.lotId, returnQty: 20 }]).expect(201);
    expect(returned.body.lines[0]).toMatchObject({ attributionCode: 'NONE_FINALIZED', workOrderId: null });
    const again = await receive([{ lotId: lot.lotId, returnQty: 1 }]).expect(400);
    expect(again.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'NOTHING_TO_RETURN' })]);
  });

  it('허용 % 정책(MATERIAL_RETURN_TOLERANCE_PCT)은 받는 상한만 늘린다 — 기대 100 · 5% 면 상한 25 · 기본값 20', async () => {
    const policy = await prisma.operation_policy.create({ data: {
      policy_code: 'MATERIAL_RETURN_TOLERANCE_PCT', item_id: fx.itemA, value_numeric: 5, effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    try {
      const wo = await producing([120], 100);
      const response = await lookup(wo.lots[0].lotNo).expect(200);
      expect([response.body.returnableQty, response.body.suggestedQty]).toEqual([25, 20]);
      expect((await receive([{ lotId: wo.lots[0].lotId, returnQty: 26 }]).expect(400)).body.errors[0].message).toBe(OVER_CONSUMED(25));
      await receive([{ lotId: wo.lots[0].lotId, returnQty: 25 }]).expect(201);
    } finally {
      await prisma.operation_policy.delete({ where: { operation_policy_id: policy.operation_policy_id } });
    }
  });
});
