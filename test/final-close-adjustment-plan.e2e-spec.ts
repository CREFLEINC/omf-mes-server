/**
 * 최종 마감 조정안(사용자 결정 2026-12-12 · W/O 마감 재고 조정 개편 ④a) — 미리보기의 adjustmentPlan.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 · 모자람 허용 20(10%)이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const REASON = '최종 마감 일괄 확인';

describe('최종 마감 조정안 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'ADJPLAN');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  type Lot = { lotId: bigint; itemId: bigint; lotNo: string };
  /** X W/O — A-LOT 들을 앞에서부터 시각 순으로 출고하고 `scan` 이 아닌 LOT 은 투입 스캔하지 않는다. 실적 200 · POP 마감. */
  async function closedWorkOrder(lots: { qty: number; scan?: boolean }[]): Promise<{ workOrderId: bigint; lots: Lot[] }> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const rows: Lot[] = [];
    for (const [index, lot] of lots.entries()) {
      const row = await fx.issuedLot(workOrderId, lot.qty, AT(0, 10 + index));
      if (lot.scan !== false) await fx.consume(workOrderId, row, lot.qty, AT(1, index)).expect(201);
      rows.push(row);
    }
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, lots: rows };
  }
  const planOf = async (workOrderId: bigint) => {
    const preview = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    return preview.body.adjustmentPlan;
  };
  const fill = (lot: Lot, qty: number, availableQty: number, stockUnconfirmed = false) =>
    ({ itemId: Number(lot.itemId), lotId: Number(lot.lotId), lotNo: lot.lotNo, qty, availableQty, stockUnconfirmed });

  it('모자람이 허용을 넘으면 늦게 출고된 재고 있는 LOT 부터 채움을 제안하고, 한 LOT 으로 모자라면 나눠 제안한다', async () => {
    const { workOrderId, lots: [first, second] } = await closedWorkOrder([{ qty: 80 }, { qty: 50 }, { qty: 30 }]);
    await fx.stock(first.lotId, 30);
    await fx.stock(second.lotId, 25);

    // 출고 160 · 기대 200 → 모자람 40 > 허용 20. 가장 늦은 third 는 재고가 없어 건너뛴다.
    expect(await planOf(workOrderId)).toEqual({ fills: [fill(second, 25, 25), fill(first, 15, 30)], inputConfirms: [], leftovers: [] });
  });

  it('허용 안의 모자람과 남음에는 채움을 제안하지 않고, 남음 품목은 남은 양과 미처리 LOT 수로 보인다', async () => {
    const within = await closedWorkOrder([{ qty: 190 }]);
    await fx.stock(within.lots[0].lotId, 100);
    expect(await planOf(within.workOrderId)).toEqual({ fills: [], inputConfirms: [], leftovers: [] });

    const surplus = await closedWorkOrder([{ qty: 120 }, { qty: 100 }]);
    await fx.stock(surplus.lots[0].lotId, 100);
    expect(await planOf(surplus.workOrderId)).toEqual({ fills: [], inputConfirms: [], leftovers: [{ itemId: Number(surplus.lots[0].itemId), surplusQty: 20, lotCount: 2 }] });
  });

  it('투입 확인 안 된 LOT 은 투입 확인을 제안하되, 채움을 제안한 LOT 은 뺀다', async () => {
    const { workOrderId, lots: [, second, third] } = await closedWorkOrder([{ qty: 100 }, { qty: 40, scan: false }, { qty: 30, scan: false }]);
    await fx.stock(third.lotId, 50);

    // 출고 170 · 모자람 30 → third 에서 30 채움. second 는 투입 확인 제안, third 는 채움이 투입 상태를 채우므로 뺀다.
    expect(await planOf(workOrderId)).toEqual({
      fills: [fill(third, 30, 50)],
      inputConfirms: [{ itemId: Number(second.itemId), lotId: Number(second.lotId), lotNo: second.lotNo, reason: REASON }],
      leftovers: [],
    });
  });

  it('자재 투입 스캔을 쓰지 않는 공정은 투입 확인을 제안하지 않는다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    await fx.issuedLot(workOrderId, 100, AT(0), 'B');
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);

    expect((await planOf(workOrderId)).inputConfirms).toEqual([]);
  });

  it('재고가 모자란 몫은 가장 늦게 출고된 LOT 의 재고 미확인 줄로 제안한다', async () => {
    const { workOrderId, lots: [, second] } = await closedWorkOrder([{ qty: 100 }, { qty: 60 }]);
    await fx.stock(second.lotId, 10);

    expect((await planOf(workOrderId)).fills).toEqual([fill(second, 10, 10), fill(second, 30, 10, true)]);
  });

  it('A5d-2 생산 창고로 오는 중인 같은 LOT 은 채울 수 있는 재고로 세지 않는다 — 채움 실행과 같다', async () => {
    const { workOrderId, lots: [, second] } = await closedWorkOrder([{ qty: 100 }, { qty: 60 }]);
    // 오는 중 25 를 먼저 심고 상태를 바꾼 뒤 가용 10 을 심는다 — 같은 위치 · 같은 상태 두 행은 유일 키에 걸린다.
    const travelling = await fx.stock(second.lotId, 25);
    await prisma.inventory_balance.update({ where: { inventory_balance_id: travelling }, data: { inventory_status_code: 'IN_TRANSIT' } });
    await fx.stock(second.lotId, 10);

    expect((await planOf(workOrderId)).fills).toEqual([fill(second, 10, 10), fill(second, 30, 10, true)]);
  });

  it('최종 마감된 W/O 는 조정안이 비어 있다', async () => {
    const { workOrderId, lots: [only] } = await closedWorkOrder([{ qty: 150 }]);
    await fx.stock(only.lotId, 100);
    expect((await planOf(workOrderId)).fills).toHaveLength(1);
    await fx.markFinalized(workOrderId);

    expect(await planOf(workOrderId)).toEqual({ fills: [], inputConfirms: [], leftovers: [] });
  });
});
