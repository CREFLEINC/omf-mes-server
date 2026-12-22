/**
 * 자동 최종 마감이 안 된 이유를 목록·미리보기에 보인다(사용자 결정 2026-12-22).
 * 품목 X(투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderAutoFinalizeRunner } from '../src/production/work-order/work-order-auto-finalize.runner';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-12-20T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('자동 최종 마감 상태 — 목록·미리보기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let runner: WorkOrderAutoFinalizeRunner;
  let itemA: { itemCode: string; itemName: string };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'AFS22');
    await fx.setup();
    runner = new WorkOrderAutoFinalizeRunner(true, prisma, { acquire: async () => true, release: async () => undefined }, app.get(WorkOrderFinalizeService));
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    itemA = { itemCode: item.item_code, itemName: item.item_name };
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const addDays = (day: string, n: number) => { const at = new Date(`${day}T00:00:00.000Z`); at.setUTCDate(at.getUTCDate() + n); return at.toISOString().slice(0, 10); };
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: HANOI }).format(new Date());

  /** X W/O — A-LOT 들을 출고하고 `scan` 인 LOT 은 출고량만큼 투입 스캔, 실적 P1·P2 각 100, POP 마감(정상). */
  async function closedWorkOrder(lots: { qty: number; scan?: boolean }[], options: { close?: boolean } = {}) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const issued = [];
    for (const [index, lot] of lots.entries()) {
      const row = await fx.issuedLot(workOrderId, lot.qty, AT(0, 10 + index));
      if (lot.scan !== false) await fx.consume(workOrderId, row, lot.qty, AT(1, index)).expect(201);
      issued.push(row);
    }
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    if (options.close !== false) expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, lots: issued };
  }

  async function listed(): Promise<Map<number, Record<string, unknown>>> {
    const response = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
      .query({ productionPlanId: Number(fx.wip.ids.planX), size: 200 }).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders')(response.body)).toBe(true);
    return new Map((response.body.items as { workOrderId: number }[]).map((row) => [row.workOrderId, row]));
  }

  it('대기 W/O 에만 autoFinalize 가 붙는다 — 막힌 이유 전부(남은 품목·양 · 투입 확인 안 된 LOT) · 막힘이 없으면 예정 날짜', async () => {
    const blocked = await closedWorkOrder([{ qty: 130 }, { qty: 80, scan: false }]);
    const matched = await closedWorkOrder([{ qty: 200 }]);
    const running = await closedWorkOrder([{ qty: 200 }], { close: false });
    const rows = await listed();
    expect(rows.get(Number(running.workOrderId))).not.toHaveProperty('autoFinalize');
    expect(rows.get(Number(blocked.workOrderId))?.autoFinalize).toEqual({
      stateCode: 'BLOCKED', dueOn: addDays(today(), 3),
      reasons: [
        { reasonCode: 'CONSUMPTION_SURPLUS', items: [{ itemId: Number(fx.itemA), ...itemA, qty: 10, uomCode: 'EA' }] },
        { reasonCode: 'INPUT_UNCONFIRMED', lotNos: [blocked.lots[1].lotNo] },
      ],
    });
    expect(rows.get(Number(matched.workOrderId))?.autoFinalize).toEqual({ stateCode: 'SCHEDULED', dueOn: addDays(today(), 3), reasons: [] });
  });

  it('반납을 받으면 이유가 바로 사라진다 — 마지막 시도는 그 시도 때 이유를 그대로 보이고 미리보기에도 있다', async () => {
    const wo = await closedWorkOrder([{ qty: 220 }]);
    const attemptDay = addDays(today(), 3);
    await runner.tick(new Date(`${attemptDay}T05:00:00.000Z`), [fx.wip.ids.plant]);
    const lastAttempt = { attemptedAt: `${attemptDay}T05:00:00.000Z`, resultCode: 'BLOCKED', reasonCodes: ['CONSUMPTION_SURPLUS'] };
    await fx.http().post(`/api/production/work-orders/${wo.workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(wo.lots[0].lotId), qty: 20 }).expect(201);
    expect((await listed()).get(Number(wo.workOrderId))?.autoFinalize).toMatchObject({
      stateCode: 'BLOCKED', reasons: [{ reasonCode: 'RETURN_NOT_RECEIVED', lotNos: [wo.lots[0].lotNo] }], lastAttempt,
    });
    await fx.returnLot(wo.lots[0].lotId, 20).expect(201);
    expect((await listed()).get(Number(wo.workOrderId))?.autoFinalize).toEqual({ stateCode: 'SCHEDULED', dueOn: attemptDay, reasons: [], lastAttempt });
    const preview = await fx.preview(wo.workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body.lastAutoFinalizeAttempt).toEqual(lastAttempt);
    // 최종 마감되면 대기가 아니다 — 지난 시도 기록은 더 보이지 않는다.
    await runner.tick(new Date(`${addDays(attemptDay, 1)}T05:00:00.000Z`), [fx.wip.ids.plant]);
    expect((await listed()).get(Number(wo.workOrderId))).not.toHaveProperty('autoFinalize');
    expect((await fx.preview(wo.workOrderId).expect(200)).body).not.toHaveProperty('lastAutoFinalizeAttempt');
  });

  it('공장 자동 마감이 꺼져 있으면 OFF — 날짜는 없고 막힌 이유는 그대로 싣는다', async () => {
    const wo = await closedWorkOrder([{ qty: 220 }]);
    const policy = await prisma.operation_policy.create({ data: {
      policy_code: 'WORK_ORDER_AUTO_FINALIZE_DAYS', plant_id: fx.wip.ids.plant, value_numeric: 0, effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    try {
      expect((await listed()).get(Number(wo.workOrderId))?.autoFinalize).toEqual({
        stateCode: 'OFF', reasons: [{ reasonCode: 'CONSUMPTION_SURPLUS', items: [{ itemId: Number(fx.itemA), ...itemA, qty: 20, uomCode: 'EA' }] }],
      });
    } finally {
      await prisma.operation_policy.delete({ where: { operation_policy_id: policy.operation_policy_id } });
    }
  });

  it('이유·상태로 거르고 쪽 수도 맞다 — 합계는 이유가 둘인 W/O 를 양쪽에 세고, 다른 조건(계획) 안·자기 거르기 앞의 범위다', async () => {
    const get = async (query: Record<string, unknown>) => {
      const response = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
        .query({ productionPlanId: Number(fx.wip.ids.planX), size: 200, ...query }).expect(200);
      expect(contractValidator(CONTRACT, 'GET /production/work-orders')(response.body)).toBe(true);
      return response.body as { items: { workOrderId: number }[]; page: { total: number }; autoFinalizeSummary?: {
        waitingCount: number; stateCounts: { stateCode: string; count: number }[]; reasonCounts: { reasonCode: string; count: number }[];
      } };
    };
    const countOf = (body: Awaited<ReturnType<typeof get>>, code: string) => {
      const summary = body.autoFinalizeSummary as NonNullable<typeof body.autoFinalizeSummary>;
      return [...summary.stateCounts.map((row) => [row.stateCode, row.count] as const), ...summary.reasonCounts.map((row) => [row.reasonCode, row.count] as const)]
        .find(([key]) => key === code)?.[1];
    };
    const before = await get({ withAutoFinalizeSummary: true });
    const both = await closedWorkOrder([{ qty: 130 }, { qty: 80, scan: false }]);
    const surplus = await closedWorkOrder([{ qty: 220 }]);
    const matched = await closedWorkOrder([{ qty: 200 }]);
    const after = await get({ withAutoFinalizeSummary: true });
    expect(after.autoFinalizeSummary?.waitingCount).toBe((before.autoFinalizeSummary?.waitingCount ?? 0) + 3);
    for (const [code, added] of [['BLOCKED', 2], ['SCHEDULED', 1], ['CONSUMPTION_SURPLUS', 2], ['INPUT_UNCONFIRMED', 1], ['RETURN_NOT_RECEIVED', 0]] as const) {
      expect([code, countOf(after, code)]).toEqual([code, (countOf(before, code) ?? 0) + added]);
    }

    const unconfirmed = await get({ autoFinalizeReasonCode: 'INPUT_UNCONFIRMED' });
    const ids = unconfirmed.items.map((row) => row.workOrderId);
    expect(ids).toContain(Number(both.workOrderId));
    expect(ids).not.toContain(Number(surplus.workOrderId));
    expect(unconfirmed.page.total).toBe(ids.length);
    expect(unconfirmed).not.toHaveProperty('autoFinalizeSummary');

    const blocked = await get({ autoFinalizeStateCode: 'BLOCKED', autoFinalizeReasonCode: 'CONSUMPTION_SURPLUS', withAutoFinalizeSummary: true });
    expect(blocked.items.map((row) => row.workOrderId)).toEqual(expect.arrayContaining([Number(both.workOrderId), Number(surplus.workOrderId)]));
    expect(blocked.items.map((row) => row.workOrderId)).not.toContain(Number(matched.workOrderId));
    expect(blocked.autoFinalizeSummary).toEqual(after.autoFinalizeSummary);

    // 다른 공장 범위면 이 W/O 들은 세지 않는다.
    const elsewhere = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
      .query({ plantId: Number(fx.wip.ids.plant) + 999_999, size: 1, withAutoFinalizeSummary: true }).expect(200);
    expect(elsewhere.body.autoFinalizeSummary.waitingCount).toBe(0);
  });
});
