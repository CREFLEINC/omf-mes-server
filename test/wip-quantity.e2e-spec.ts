/**
 * 피처 018 반제품 수량 재고 S1 — 남은 수량 셈이 「실적 − 투입 − 옛 자동 연결 + 조정」으로 넓어지고(FR-001·R-1), 배포 전 W/O 의 옛 자동 연결이
 * 그 셈을 상한으로 쓰며(FR-007·SC-008), 배포가 반제품 대조 표시를 켠다(R-3). 바탕은 `support/wip-lot-fixture.ts`(omf-all-around#365).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { Body } from './support/trace-tree-fixture';
import { contractValidator, WipLotFixture } from './support/wip-lot-fixture';

const PRODUCED_AT = '2026-11-25T01:00:00.000Z';
const INPUT_AT = '2026-11-25T02:00:00.000Z';
const NEXT_RESULT_AT = '2026-11-25T03:00:00.000Z';

describe('반제품 수량 재고 — 셈·옛 자동 연결·대조 표시 (피처 018 S1, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'WIPQTY', ['W-02-13']);
    await fx.setup();
    // 품목 ABC Rev 1 공정 20 은 「자재 투입 스캔」 끔 — 배포 전 W/O 는 반제품을 옛 자동 연결로 잇는다(F-7).
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.operations.abc1_20 }, data: { material_input_managed: false } });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공정 10 W/O — 실적 60·40 을 두 반제품 LOT(S1·S2)에 배분. */
  async function semis(): Promise<{ workOrderId: bigint; s1: bigint; s2: bigint }> {
    const { workOrderId, lots } = await fx.releasedWorkOrder('abc1_10', 100, 60);
    await fx.result(workOrderId, lots[0].lot_id, 60, PRODUCED_AT).expect(201);
    await fx.result(workOrderId, lots[1].lot_id, 40, PRODUCED_AT).expect(201);
    return { workOrderId, s1: lots[0].lot_id, s2: lots[1].lot_id };
  }

  /** 배포 전 상태를 흉내 낸 공정 20 W/O(wip_reconcile=false) — 선후행으로 앞 W/O 에 잇고 실적 `qty`. */
  async function legacyNext(predecessor: bigint, qty: number): Promise<bigint> {
    const { workOrderId, lots } = await fx.releasedWorkOrder('abc1_20', 100, 100);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { wip_reconcile: false } });
    await prisma.work_order_dependency.create({ data: { predecessor_work_order_id: predecessor, successor_work_order_id: workOrderId } });
    await fx.result(workOrderId, lots[0].lot_id, qty, NEXT_RESULT_AT).expect(201);
    return workOrderId;
  }

  const finalize = (workOrderId: bigint) => prisma.$transaction((tx) => app.get(WorkOrderFinalizeService).finalizeWithin(tx, workOrderId, 'AUTO'));
  const chainOf = async (workOrderId: bigint) => (await prisma.lot_relation.findMany({
    where: { source_event_id: workOrderId, allocation_method_code: 'FINAL_CLOSE_WIP_CHAIN' }, orderBy: { source_lot_id: 'asc' },
  })).map((row) => [row.source_lot_id, Number(row.material_qty)]);
  const remaining = async (lotId: bigint) => (await fx.getLot(lotId).expect(200)).body.lot.wipRemainingQty as number;
  const adjust = (lotId: bigint, qty: number) => prisma.wip_lot_adjustment.create({ data: {
    lot_id: lotId, plant_id: fx.ids.plant, adjust_qty: qty, uom_id: fx.ids.uom, reason_code: 'SCRAP', adjusted_by: fx.ids.userId,
    idempotency_key: randomUUID(),
  } });

  it('Q15·US2-8·FR-007·SC-008 — 배포 전 W/O(공정 20 끔) 최종 마감은 배포 전 규칙과 같은 LOT·양(S1 60·S2 15)을 잇고, 그 뒤 S1·S2 남은 수량이 연결 양만큼 준다', async () => {
    const { workOrderId, s1, s2 } = await semis();
    const next = await legacyNext(workOrderId, 75);
    expect([await remaining(s1), await remaining(s2)]).toEqual([60, 40]);

    await finalize(next);

    expect(await chainOf(next)).toEqual([[s1, 60], [s2, 15]]);
    expect([await remaining(s1), await remaining(s2)]).toEqual([0, 25]);
  });

  it('R-1·FR-001 — 옛 자동 연결 상한은 넓힌 남은 수량이다(S1 에 조정 −10 이 있으면 S1 50 만 잇고 S2 에서 25)', async () => {
    const { workOrderId, s1, s2 } = await semis();
    await adjust(s1, -10);
    const next = await legacyNext(workOrderId, 75);

    await finalize(next);

    expect(await chainOf(next)).toEqual([[s1, 50], [s2, 25]]);
    expect([await remaining(s1), await remaining(s2)]).toEqual([0, 15]);
  });

  it('FR-002 — 넓힌 셈으로 막는다: 409 WIP_QTY_EXCEEDED meta 에 chainedQty·adjustedQty 가 실린다', async () => {
    const { workOrderId, s2 } = await semis();
    await finalize(await legacyNext(workOrderId, 75));
    await adjust(s2, -5);
    // 다른 Rev 의 공정 20(투입 스캔 켬) W/O 에 S2 를 넣는다 — 남은 = 40 − 15(연결) − 5(조정) = 20.
    const { workOrderId: other } = await fx.releasedWorkOrder('abc2_20', 100, 100);

    const response = await fx.consume(other, { lotId: s2, itemId: fx.ids.itemAbc }, 30, INPUT_AT).expect(409);

    expect(response.body).toEqual({
      errors: [expect.objectContaining({ field: 'inputQty', code: 'WIP_QTY_EXCEEDED', message: '남은 수량을 넘습니다 (남은 20)' })],
      meta: { remainingQty: 20, producedQty: 40, chainedQty: 15, adjustedQty: -5 },
    });
    expect(contractValidator('production-02생산실행.json', 'POST /production/material-consumptions', 409)(response.body)).toBe(true);
    await fx.consume(other, { lotId: s2, itemId: fx.ids.itemAbc }, 20, INPUT_AT).expect(201);
    expect(await remaining(s2)).toBe(0);
  });

  it('Q30·G-4 — 추적: 반제품을 만든 W/O 가 최종 마감 전이면 「남은 n」이 없고, 뒤에는 넓힌 남은 수량(실적 100 − 투입 60 − 조정 10 = 30)이다', async () => {
    const material = { lotId: await fx.materialLot(1000), itemId: fx.ids.itemA };
    const { workOrderId, lots } = await fx.releasedWorkOrder('abc1_10', 100, 100);
    await fx.consume(workOrderId, material, 100, INPUT_AT).expect(201);
    await fx.result(workOrderId, lots[0].lot_id, 100, PRODUCED_AT).expect(201);
    const { workOrderId: next } = await fx.releasedWorkOrder('abc2_20', 100, 100);
    await fx.consume(next, { lotId: lots[0].lot_id, itemId: fx.ids.itemAbc }, 60, INPUT_AT).expect(201);
    await adjust(lots[0].lot_id, -10);
    const node = async () => {
      const body = (await fx.http().get('/api/trace/forward-tree').query({ plantId: Number(fx.ids.plant), lotId: Number(lots[0].lot_id) })
        .set('Cookie', fx.cookie).expect(200)).body as Body;
      return ((body.nodes as Body[]).find((one) => one.nodeKey === `L:${lots[0].lot_id}`) as Body).lot;
    };

    expect((await node()).wipRemainingQty).toBeNull();
    await finalize(workOrderId);
    expect((await node()).wipRemainingQty).toBe(30);
    expect(await remaining(lots[0].lot_id)).toBe(30);
  });

  it('R-3·T013 — 배포가 wipReconcile=true 를 켜고, 배포 전(마이그레이션 전) W/O 는 false 다', async () => {
    const planned = await fx.plannedWorkOrder('abc1_10', 10);
    const { workOrderId } = await fx.releasedWorkOrder('abc1_10', 10, 10);
    const get = (id: bigint) => fx.http().get(`/api/production/work-orders/${id}`).set('Cookie', fx.cookie).expect(200);

    expect((await get(workOrderId)).body).toMatchObject({ wipReconcile: true, consumptionReconcile: true });
    expect((await get(planned)).body).toMatchObject({ wipReconcile: false });
    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}')((await get(workOrderId)).body)).toBe(true);
  });
});
