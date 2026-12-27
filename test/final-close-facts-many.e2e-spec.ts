/**
 * 최종 마감 대조를 여러 W/O 에 한 번에 센 값(`loadFinalCloseFactsMany`) — 한 건씩 센 값과 같고, 질의 수가 W/O 수와 상관없다.
 * W/O 목록의 마감 판정과 「소모 불일치」·자동 최종 마감 거르기가 이 값을 쓴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFacts, loadFinalCloseFacts, loadFinalCloseFactsMany } from '../src/production/work-order/final-close-load';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-11-26T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('여러 W/O 최종 마감 대조 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCM27', ['W-01-10', 'P-02-06', 'W-02-06']);
    await fx.setup();
    await fixtures();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: object) => fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body).expect(201);

  async function fixtures(): Promise<void> {
    // 넘친 자재 — 일부만 투입 확인, 일부는 받는 W/O 로 넘긴다. 실적 하나는 정정한다.
    const sender = await fx.released('x_10', 100, 2);
    const receiver = await fx.released('x_10', 50, 1);
    const [first, second] = [await fx.issuedLot(sender.workOrderId, 150, AT(0)), await fx.issuedLot(sender.workOrderId, 80, AT(1))];
    await fx.consume(sender.workOrderId, first, 150, AT(2)).expect(201);
    const result = await fx.result(sender.workOrderId, sender.slots[0].lot_id, 100, AT(3), 4).expect(201);
    await fx.http().post(`/api/production/production-results/${result.body.productionResultId}:correct`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY', goodQty: 90 }).expect(201);
    await fx.result(sender.workOrderId, sender.slots[1].lot_id, 60, AT(4)).expect(201);
    await fx.result(receiver.workOrderId, receiver.slots[0].lot_id, 50, AT(5)).expect(201);
    await adjust(sender.workOrderId, { kind: 'TRANSFER', lotId: Number(second.lotId), qty: 30, toWorkOrderId: Number(receiver.workOrderId) });
    // 투입 스캔을 안 쓰는 공정 — 출고 순서로 센다.
    const unscanned = await fx.released('q_10', 40, 1);
    await fx.issuedLot(unscanned.workOrderId, 25, AT(1), 'B');
    await fx.result(unscanned.workOrderId, unscanned.slots[0].lot_id, 40, AT(6)).expect(201);
    // 앞 공정 반제품을 옛 자동 연결로 세는 W/O 와 투입 기록으로 대조하는 W/O.
    const previous = await fx.released('abc1_10', 60, 2);
    await fx.result(previous.workOrderId, previous.slots[0].lot_id, 60, AT(1)).expect(201);
    await fx.result(previous.workOrderId, previous.slots[1].lot_id, 40, AT(2)).expect(201);
    const [chained, reconciled] = [await fx.released('abc1_20', 75, 1), await fx.released('abc1_20', 20, 1)];
    await prisma.work_order.update({ where: { work_order_id: chained.workOrderId }, data: { wip_reconcile: false } });
    await prisma.work_order_dependency.create({ data: { predecessor_work_order_id: previous.workOrderId, successor_work_order_id: chained.workOrderId } });
    await fx.result(chained.workOrderId, chained.slots[0].lot_id, 75, AT(7)).expect(201);
    await fx.result(reconciled.workOrderId, reconciled.slots[0].lot_id, 20, AT(8)).expect(201);
    const cancelled = await fx.released('x_10', 30, 1);
    await fx.issuedLot(cancelled.workOrderId, 12, AT(1));
    await prisma.work_order.update({ where: { work_order_id: cancelled.workOrderId }, data: { status_code: 'CANCELLED' } });
    const empty = await fx.released('x_10', 10, 1);
    Object.assign(ids, { sender: sender.workOrderId, receiver: receiver.workOrderId, unscanned: unscanned.workOrderId, chained: chained.workOrderId,
      reconciled: reconciled.workOrderId, cancelled: cancelled.workOrderId, empty: empty.workOrderId });
  }

  /** 환산표는 같이 읽은 품목이 더 들 뿐이고, 투입 줄의 순서는 정해져 있지 않다. */
  const comparable = ({ table: _, inputs, ...facts }: FinalCloseFacts) => ({ ...facts, inputs: [...inputs].sort((a, b) => Number(a.id - b.id)) });

  it('한 번에 센 값이 한 건씩 센 값과 같고 보낸 순서대로다 — 없는 W/O 는 빠진다', async () => {
    const order = Object.values(ids).reverse();
    const many = await loadFinalCloseFactsMany(prisma, [order[0], 999_999_999n, ...order.slice(1)]);
    expect(many.map((facts) => facts.workOrderId)).toEqual(order);
    for (const facts of many) expect(comparable(facts)).toEqual(comparable(await loadFinalCloseFacts(prisma, facts.workOrderId)));

    const of = (key: string) => many.find((facts) => facts.workOrderId === ids[key]) as FinalCloseFacts;
    expect(of('sender').reconcile.blockers.map((row) => row.code)).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);
    expect(of('sender').producedTotal.toNumber()).toBe(154);
    expect(of('receiver').issuedLots.lots.map((lot) => lot.tally.transferredIn.toNumber())).toEqual([30]);
    expect(of('unscanned').materials.map((row) => [row.source, row.usedQty.toNumber()])).toEqual([['ISSUE', 25]]);
    expect(of('chained').wipMaterials.map((row) => [row.source, row.portions.map((p) => p.qty.toNumber())])).toEqual([['WIP_CHAIN', [60, 15]]]);
    expect(of('reconciled').reconcile.blockers).toContainEqual(expect.objectContaining({ code: 'WIP_INPUT_SHORTAGE' }));
    expect(of('cancelled').cancelledAt).not.toBeNull();
  });

  it('질의 수가 W/O 수와 상관없다', async () => {
    const counted = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    let queries = 0;
    counted.$on('query', () => { queries += 1; });
    const count = async (workOrderIds: bigint[]) => { queries = 0; await loadFinalCloseFactsMany(counted as unknown as PrismaService, workOrderIds); return queries; };
    try {
      const same = [ids.sender, ids.receiver, ids.chained, ids.reconciled, ids.unscanned];
      const more: bigint[] = [];
      for (const _ of Array(5)) more.push((await fx.released('x_10', 10, 1)).workOrderId);
      expect(await count([...same, ...more])).toBe(await count(same));
    } finally {
      await counted.$disconnect();
    }
  });
});
