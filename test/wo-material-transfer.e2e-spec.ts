/**
 * W/O 자재 넘김(W/O 배포 자재 부족 개편 ⑥ · 사용자 결정 2026-12-10) — 라인에 남은 자재 LOT 을 같은 라인의 다음 W/O 로 넘긴다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('W/O 자재 넘김 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WMT6');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** X W/O — A-LOT 하나를 `issued` 만큼 출고·투입 스캔하고 실적 P1·P2 각 100, 마감. */
  async function closedWorkOrder(issued: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, issued, AT(0, 10));
    await fx.consume(workOrderId, lot, issued, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, slots, lot };
  }
  const transfer = (from: bigint, to: bigint, lot: { lotId: bigint; itemId: bigint }, qty: number) =>
    prisma.work_order_close_adjustment.create({ data: {
      work_order_id: from, to_work_order_id: to, kind_code: 'TRANSFER', item_id: lot.itemId, lot_id: lot.lotId, qty, uom_id: fx.uom, created_by: fx.wip.ids.userId,
    } });
  const lots = async (workOrderId: bigint) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200)).body.items as Record<string, unknown>[];
  const material = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body as { blockers: string[]; materials: Record<string, unknown>[] };

  it('보낸 W/O(출고 220 · 기대 200)는 20 을 넘기면 대조가 맞고, 받은 W/O(출고 180 · 기대 200)는 받은 20 으로 맞는다 — 최종 마감 계보도 보낸 쪽 200 · 받은 쪽 180 + 20', async () => {
    const a = await closedWorkOrder(220);
    const b = await closedWorkOrder(180);
    expect((await material(a.workOrderId)).materials[0]).toMatchObject({ actualQty: 220, diffQty: 20, judgement: 'SURPLUS' });
    expect((await material(b.workOrderId)).materials[0]).toMatchObject({ actualQty: 180, diffQty: -20, judgement: 'SHORTAGE' });

    await transfer(a.workOrderId, b.workOrderId, a.lot, 20);

    expect(await material(a.workOrderId)).toMatchObject({ blockers: [], materials: [{ issuedQty: 220, actualQty: 200, diffQty: 0, judgement: 'MATCH' }] });
    expect((await lots(a.workOrderId)).find((row) => row.lotId === Number(a.lot.lotId))).toMatchObject({ issuedQty: 220, remainingQty: 200 });
    // 받은 LOT 은 출고 없이 줄이 서고(맨 위 — 가장 늦게 들어왔다), 스캔 전이라 투입 확인 대상이다.
    const received = await lots(b.workOrderId);
    expect(received.map((row) => row.lotId)).toEqual([Number(a.lot.lotId), Number(b.lot.lotId)]);
    expect(received[0]).toMatchObject({ issuedQty: 0, remainingQty: 20, inputState: 'NONE', inputRequired: true });
    expect(await material(b.workOrderId)).toMatchObject({ blockers: ['INPUT_UNCONFIRMED'], materials: [{ issuedQty: 180, actualQty: 200, diffQty: 0, judgement: 'MATCH' }] });

    expect((await fx.finalize(a.workOrderId)).status).toBe(200);
    expect(await fx.matches(a.workOrderId)).toEqual([
      [a.slots[0].lot_id, a.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [a.slots[1].lot_id, a.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
    // 받은 LOT 투입 스캔은 뒤 PR 이 연다 — 여기서는 투입 확인 기록을 직접 넣어 계보만 본다.
    await prisma.work_order_close_adjustment.create({ data: {
      work_order_id: b.workOrderId, kind_code: 'INPUT_CONFIRM', item_id: a.lot.itemId, lot_id: a.lot.lotId, reason_text: '넘겨받아 투입', created_by: fx.wip.ids.userId,
    } });
    expect((await fx.finalize(b.workOrderId)).status).toBe(200);
    expect(await fx.matches(b.workOrderId)).toEqual([
      [b.slots[0].lot_id, b.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [b.slots[1].lot_id, a.lot.lotId, 20, 'FINAL_CLOSE_ISSUE_ORDER'],
      [b.slots[1].lot_id, b.lot.lotId, 80, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('취소한 넘김은 세지 않는다 · 같은 W/O·같은 LOT 에 살아 있는 넘김은 하나다(취소한 뒤에는 다시 넘길 수 있다)', async () => {
    const a = await closedWorkOrder(220);
    const b = await closedWorkOrder(180);
    const first = await transfer(a.workOrderId, b.workOrderId, a.lot, 20);
    await expect(transfer(a.workOrderId, b.workOrderId, a.lot, 5)).rejects.toThrow();

    await prisma.work_order_close_adjustment.update({ where: { work_order_close_adjustment_id: first.work_order_close_adjustment_id }, data: { cancelled_at: new Date() } });
    expect((await material(a.workOrderId)).materials[0]).toMatchObject({ actualQty: 220, judgement: 'SURPLUS' });
    expect((await lots(b.workOrderId)).map((row) => row.lotId)).toEqual([Number(b.lot.lotId)]);

    await transfer(a.workOrderId, b.workOrderId, a.lot, 20);
    expect((await material(a.workOrderId)).materials[0]).toMatchObject({ actualQty: 200, judgement: 'MATCH' });
  });
});
