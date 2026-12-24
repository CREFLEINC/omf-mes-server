/**
 * 반납 입고 — 실적으로 쓴 양을 뺀 반납 가능 양·남은 양 참고값·허용 10%(사용자 결정 2026-12-10).
 * 품목 X(1공정 · BOM 자재 A 개당 1) — 실적 100 이면 기대 사용량 A 100 · 허용 10 이다(최종 마감 대조와 같은 셈).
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
    fx = new FinalCloseFixture(app, prisma, 'MRC20', ['P-02-06']);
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

  it('실적 뒤 LOT 조회는 쓴 양을 뺀 남은 양 20 을 참고값으로, 허용 10% 를 더한 30 을 상한으로 낸다 — 120 출고 · 실적 100', async () => {
    const wo = await producing([120], 100);
    const response = await lookup(wo.lots[0].lotNo).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/lot-lookup')(response.body)).toBe(true);
    expect([response.body.returnableQty, response.body.suggestedQty]).toEqual([30, 20]);
  });

  it('실적 전에는 쓴 양이 없어 출고 전량이다', async () => {
    const wo = await producing([120], 0);
    const response = await lookup(wo.lots[0].lotNo).expect(200);
    expect([response.body.returnableQty, response.body.suggestedQty]).toEqual([120, 120]);
  });

  it('반납 가능을 넘는 반납은 400 RANGE 「실적으로 쓴 양을 빼고…」 — 재고·원장이 그대로다, 상한까지는 받는다', async () => {
    const wo = await producing([120], 100);
    const before = await fx.onHand(wo.lots[0].lotId);
    const over = await receive([{ lotId: wo.lots[0].lotId, returnQty: 31 }]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].returnQty', code: 'RANGE', message: OVER_CONSUMED(30) })]);
    expect(await fx.onHand(wo.lots[0].lotId)).toBe(before);
    expect(await prisma.material_return_line.count({ where: { lot_id: wo.lots[0].lotId } })).toBe(0);
    await receive([{ lotId: wo.lots[0].lotId, returnQty: 30 }]).expect(201);
    expect(await fx.onHand(wo.lots[0].lotId)).toBe(before + 30);
  });

  it('한 요청의 같은 품목 두 줄은 품목 남은 양을 앞 줄부터 나눠 쓴다 — 100·100 출고 · 실적 100 이면 합 110(허용 10 포함)까지', async () => {
    const wo = await producing([100, 100], 100);
    const [a, b] = wo.lots;
    expect((await lookup(a.lotNo).expect(200)).body.returnableQty).toBe(100);
    expect((await lookup(b.lotNo).expect(200)).body.returnableQty).toBe(100);
    const over = await receive([{ lotId: a.lotId, returnQty: 100 }, { lotId: b.lotId, returnQty: 11 }]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({ field: 'lines[1].returnQty', code: 'RANGE', message: OVER_CONSUMED(10) })]);
    await receive([{ lotId: a.lotId, returnQty: 60 }, { lotId: b.lotId, returnQty: 50 }]).expect(201);
    // 품목 여지를 다 썼다 — 두 LOT 모두 남은 양이 없다.
    await lookup(a.lotNo).expect(400);
    await lookup(b.lotNo).expect(400);
  });

  it('동시성 — 같은 W/O · 같은 품목의 다른 LOT 두 요청이 품목 상한 110 을 100 씩 노리면 하나만 201 이다', async () => {
    const wo = await producing([100, 100], 100);
    const statuses = (await Promise.all(wo.lots.map((lot) => receive([{ lotId: lot.lotId, returnQty: 100 }])))).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
  });

  it('W/O 로 찾기 LOT 목록은 같은 셈을 내고, 실적으로 다 쓴 LOT 은 빠진다 — 90 출고 · 실적 100 이면 상한 −10 + 10 = 0', async () => {
    const wo = await producing([90], 100);
    const empty = await fx.http().get(`/api/production/material-returns/work-orders/${wo.workOrderId}/lots`).set('Cookie', fx.cookie).expect(200);
    expect(empty.body.items).toEqual([]);
    const half = await producing([150], 100);
    const listed = await fx.http().get(`/api/production/material-returns/work-orders/${half.workOrderId}/lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/material-returns/work-orders/{workOrderId}/lots')(listed.body)).toBe(true);
    expect(listed.body.items.map((lot: { returnableQty: number; suggestedQty: number }) => [lot.returnableQty, lot.suggestedQty])).toEqual([[60, 50]]);
    // W/O 로 찾기 목록도 같은 셈으로 거른다(#489) — 다 쓴 W/O 는 목록에 없고, 남은 W/O 는 LOT 1건으로 나온다.
    const found = async (workOrderId: bigint) => {
      const { work_order_no: q } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
      const response = await fx.http().get('/api/production/material-returns/work-orders').query({ q }).set('Cookie', fx.cookie).expect(200);
      expect(contractValidator(CONTRACT, 'GET /production/material-returns/work-orders')(response.body)).toBe(true);
      return [response.body.page.total, ...response.body.items.map((row: { workOrderId: number; returnableLotCount: number }) => [row.workOrderId, row.returnableLotCount])];
    };
    expect(await found(wo.workOrderId)).toEqual([0]);
    expect(await found(half.workOrderId)).toEqual([1, [Number(half.workOrderId), 1]]);
  });

  it.each(['폐기', '퍼지'])('%s 한 양은 창고 반납으로 받지 않는다 — 같은 품목의 다른 LOT 이 남아 있어도 그 LOT 은 6 − 2 = 4 까지', async (kind) => {
    const { workOrderId, lots: [lot] } = await producing([6, 25], 0);
    if (kind === '폐기') {
      await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
        .send({ kind: 'SCRAP', reason: '오염', lotId: Number(lot.lotId), qty: 2 }).expect(201);
    } else {
      await fx.http().post('/api/production/purges').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
        .send({ workOrderId: Number(workOrderId), lotId: Number(lot.lotId), purgeQty: 2, uomId: Number(fx.uom), reasonCode: 'COLOR_CHANGE', occurredAt: AT(1) }).expect(201);
    }

    expect((await lookup(lot.lotNo).expect(200)).body.returnableQty).toBe(4);
    const listed = await fx.http().get(`/api/production/material-returns/work-orders/${workOrderId}/lots`).set('Cookie', fx.cookie).expect(200);
    expect((listed.body.items as { lotId: number; returnableQty: number }[]).find((row) => row.lotId === Number(lot.lotId))?.returnableQty).toBe(4);
    const over = await receive([{ lotId: lot.lotId, returnQty: 6 }]).expect(400);
    expect(over.body.errors).toEqual([expect.objectContaining({ code: 'RANGE', message: '출고된 양보다 많이 반납할 수 없습니다 (반납 가능 4)' })]);
    await receive([{ lotId: lot.lotId, returnQty: 4 }]).expect(201);
    await lookup(lot.lotNo).expect(400);
  });

  it('반납했다가 다시 출고한 LOT 도 최종 마감 뒤의 반납을 여지에서 뺀다 — 100 반납 · 60 재출고 · 실적 40 이면 합 24 까지', async () => {
    const { workOrderId, lots: [lot] } = await producing([100], 0);
    await receive([{ lotId: lot.lotId, returnQty: 100 }]).expect(201);
    await fx.issue(lot.lotId, 60, workOrderId, AT(3));
    await fx.result(workOrderId, (await fx.wip.slots(workOrderId))[0].lot_id, 40, AT(4)).expect(201);
    await fx.markFinalized(workOrderId);
    await receive([{ lotId: lot.lotId, returnQty: 20 }]).expect(201);
    const again = await receive([{ lotId: lot.lotId, returnQty: 5 }]).expect(400);
    expect(again.body.errors).toEqual([expect.objectContaining({ code: 'RANGE', message: OVER_CONSUMED(4) })]);
  });

  it('최종 마감 뒤에는 현장 반납으로 적고 아직 가져오지 않은 양만 받는다 — 귀속 없음 반납도 여지에서 빠져 두 번 받지 않는다(남는 건 허용 10 뿐)', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(workOrderId, 120, AT(0, 10));
    await fx.consume(workOrderId, lot, 120, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 20 }).expect(201);
    // 지금은 창고가 안 받은 반납이 있으면 최종 마감을 막는다 — 그 전에 이렇게 최종 마감된 W/O 를 흉내 낸다.
    await fx.markFinalized(workOrderId);
    const returned = await receive([{ lotId: lot.lotId, returnQty: 20 }]).expect(201);
    expect(returned.body.lines[0]).toMatchObject({ attributionCode: 'NONE_FINALIZED', workOrderId: null });
    const again = await receive([{ lotId: lot.lotId, returnQty: 11 }]).expect(400);
    expect(again.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].returnQty', code: 'RANGE', message: OVER_CONSUMED(10) })]);
  });
});
