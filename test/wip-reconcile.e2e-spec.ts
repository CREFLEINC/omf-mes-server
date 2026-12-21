/**
 * 피처 018 반제품 대조 — 대조 대상 W/O(018 배포 뒤 · 연동 아님 · 외주 아닌 바로 앞 공정)는 최종 마감 때 반제품 투입 합 < 실적 합이면
 * `WIP_INPUT_SHORTAGE` 로 막히고(관리웹·마감하고 최종 마감·자동·목록 칩), 반제품은 투입 기록으로만 매칭한다(FR-005·006·023 · K-3).
 * W/O 단건 `withWipReconcile` 이 같은 셈을 싣는다(FR-008d). 바탕은 `support/final-close-fixture.ts`(품목 ABC 공정 20 = 자재 투입 스캔 끔).
 * 공정 20 에 BOM 자재 B(개당 1)를 더해 자재 대조·매칭(출고 순서)도 함께 본다(SC-007).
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

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
const HANOI = 'Asia/Ho_Chi_Minh';
type Lot = { lotId: bigint; itemId: bigint };

describe('반제품 대조 (피처 018 S3, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WIPRC');
    await fx.setup();
    // 공정 20 의 BOM 자재 B(개당 1) — 「자재 투입 스캔」 끔 공정의 자재는 출고 순서로 매칭·대조한다(US4 · SC-007).
    const bom = await prisma.bom.findFirstOrThrow({ where: { bom_code: `${fx.prefix}-BOM-ABC1` } });
    if (await prisma.bom_component.count({ where: { bom_id: bom.bom_id, component_item_id: fx.ids.itemB } }) === 0) {
      await prisma.bom_component.create({ data: {
        bom_id: bom.bom_id, component_item_id: fx.ids.itemB, required_qty: 1, routing_operation_id: fx.wip.operations.abc1_20, uom_id: fx.uom, sequence_no: 2,
      } });
    }
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공정 10 W/O — 반제품 S1 60·S2 40. */
  async function semis(): Promise<{ s1: Lot; s2: Lot }> {
    const { workOrderId, slots } = await fx.released('abc1_10', 60, 2);
    await fx.result(workOrderId, slots[0].lot_id, 60, AT(1)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 40, AT(1)).expect(201);
    const itemId = fx.wip.ids.itemAbc;
    return { s1: { lotId: slots[0].lot_id, itemId }, s2: { lotId: slots[1].lot_id, itemId } };
  }

  const input = (workOrderId: bigint, lot: Lot, qty: number, at: string, inputPathCode = 'SCAN') =>
    fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: at, inputPathCode });

  /** 공정 20 W/O(끔 · 대조 대상) — 자재 B M1 을 `result` 만큼 출고, 반제품 투입, 실적 `result`. */
  async function op20(inputs: [Lot, number, string?][], result = 75, operation: 'abc1_20' | 'abc2_20' = 'abc1_20') {
    const { workOrderId, slots } = await fx.released(operation, result, 1);
    const m1 = operation === 'abc1_20' ? await fx.issuedLot(workOrderId, result, AT(2), 'B') : null;
    for (const [index, [lot, qty, path]] of inputs.entries()) await input(workOrderId, lot, qty, AT(3 + index), path).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, result, AT(6)).expect(201);
    return { workOrderId, t1: slots[0].lot_id, m1 };
  }

  it('Q7·US2-1·FR-005·FR-008a — 미리보기: 반제품 대조 줄 실적 75·투입 60·부족 15, 막힘 WIP_INPUT_SHORTAGE, 반제품은 materials[] 에 없다', async () => {
    const { s1 } = await semis();
    const { workOrderId } = await op20([[s1, 60]]);

    const preview = await fx.preview(workOrderId).expect(200);

    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body.wipReconcile).toMatchObject({
      target: true, sourceOperation: { operationSeq: 10, processCode: `${fx.prefix}-P10`, processName: '가공', processNameVi: 'Gia công' },
      itemId: Number(fx.wip.ids.itemAbc), uomCode: 'EA', producedQty: 75, wipInputQty: 60, shortageQty: 15,
    });
    expect(preview.body.blockers).toEqual(['WIP_INPUT_SHORTAGE']);
    expect(preview.body.materials.map((m: { judgement: string }) => m.judgement)).toEqual(['MATCH']);
  });

  it('Q8·SC-003 — :finalize 는 409 FINAL_CLOSE_BLOCKED(meta.reasons WIP_INPUT_SHORTAGE)이고 「마감하고 최종 마감」이면 마감도 되돌린다', async () => {
    const { s1 } = await semis();
    const { workOrderId } = await op20([[s1, 60]]);

    const response = await fx.finalize(workOrderId);

    expect([response.status, response.body.code]).toEqual([409, 'FINAL_CLOSE_BLOCKED']);
    expect(response.body.meta.reasons).toEqual([{ code: 'WIP_INPUT_SHORTAGE', producedQty: 75, wipInputQty: 60, shortageQty: 15 }]);
    expect(response.body.message).toContain('반제품 투입이 실적보다 15 부족합니다');
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    expect([row.status_code, row.closed_at]).toEqual(['IN_PROGRESS', null]);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: workOrderId } })).toBe(0);
  });

  it('Q22·US4-2·US4-3·SC-007·Q25·SC-009 — 끔 공정: 반제품 S1 60(스캔)·S2 15(목록), 실적 75, 자재 맞춤 → 「투입 확인 안 됨」 없이 최종 마감, 계보 M1(출고 순서)·S1·S2(투입)', async () => {
    const { s1, s2 } = await semis();
    const { workOrderId, t1, m1 } = await op20([[s1, 60], [s2, 15, 'LIST']]);

    const preview = await fx.preview(workOrderId).expect(200);
    expect(preview.body).toMatchObject({ blockers: [], wipReconcile: { target: true, wipInputQty: 75, shortageQty: 0 } });
    expect(preview.body.lots.every((lot: { inputRequired: boolean }) => !lot.inputRequired)).toBe(true);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(await fx.matches(workOrderId)).toEqual(expect.arrayContaining([
      [t1, m1?.lotId, 75, 'FINAL_CLOSE_ISSUE_ORDER'],
      [t1, s1.lotId, 60, 'FINAL_CLOSE_INPUT_ORDER'],
      [t1, s2.lotId, 15, 'FINAL_CLOSE_INPUT_ORDER'],
    ]));
    expect(await fx.matches(workOrderId)).toHaveLength(3);
    // FR-023 — 대조 대상 W/O 는 옛 자동 연결을 만들지 않는다.
    expect(await prisma.lot_relation.count({ where: { source_event_id: workOrderId, allocation_method_code: 'FINAL_CLOSE_WIP_CHAIN' } })).toBe(0);
    expect((await fx.wip.getLot(s2.lotId).expect(200)).body.lot.wipRemainingQty).toBe(25);
  });

  it('Q11·US2-4 — 반제품 투입 80 · 실적 75 는 막지 않고 계보에 80 이 잇는다', async () => {
    const { s1, s2 } = await semis();
    const { workOrderId } = await op20([[s1, 60], [s2, 20]]);

    expect((await fx.preview(workOrderId).expect(200)).body).toMatchObject({ blockers: [], wipReconcile: { wipInputQty: 80, shortageQty: 0 } });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    const wip = (await fx.matches(workOrderId)).filter(([, source]) => source === s1.lotId || source === s2.lotId);
    expect(wip.reduce((acc, [, , qty]) => acc + qty, 0)).toBe(80);
  });

  it('Q12·US2-5 — 첫 공정 W/O 는 반제품 대조 줄이 없다(wipReconcile null)', async () => {
    const { workOrderId } = await fx.released('abc1_10', 10, 1);
    expect((await fx.preview(workOrderId).expect(200)).body.wipReconcile).toBeNull();
  });

  it('Q23·US4-4 — 켬 공정 W/O(다른 Rev 공정 20)도 반제품은 대조한다', async () => {
    const { s1 } = await semis();
    const { workOrderId } = await op20([[s1, 50]], 75, 'abc2_20');
    expect((await fx.preview(workOrderId).expect(200)).body).toMatchObject({ materialInputScan: true, wipReconcile: { target: true, shortageQty: 25 } });
    expect((await fx.preview(workOrderId).expect(200)).body.blockers).toContain('WIP_INPUT_SHORTAGE');
  });

  it('Q32·K-3 — 선후행을 그리지 않은 W/O 도 대상(막힘) · 바로 앞 공정이 외주면 대상 아님', async () => {
    const { s1 } = await semis();
    const { workOrderId } = await op20([[s1, 10]]);
    expect(await prisma.work_order_dependency.count({ where: { successor_work_order_id: workOrderId } })).toBe(0);
    expect((await fx.preview(workOrderId).expect(200)).body.blockers).toEqual(['WIP_INPUT_SHORTAGE']);

    await prisma.routing_operation.update({ where: { routing_operation_id: fx.wip.operations.oth_10 }, data: { is_subcontract: true } });
    try {
      const oth = await fx.released('oth_20', 10, 1);
      await fx.result(oth.workOrderId, oth.slots[0].lot_id, 10, AT(6)).expect(201);
      expect((await fx.preview(oth.workOrderId).expect(200)).body).toMatchObject({ wipReconcile: null, blockers: [] });
    } finally {
      await prisma.routing_operation.update({ where: { routing_operation_id: fx.wip.operations.oth_10 }, data: { is_subcontract: false } });
    }
  });

  it('Q15·Q16·US2-8·FR-007 — 배포 전 W/O 와 연동 W/O 는 대조 대상이 아니다(target false · 막지 않음)', async () => {
    const legacy = await op20([]);
    await prisma.work_order.update({ where: { work_order_id: legacy.workOrderId }, data: { wip_reconcile: false } });
    expect((await fx.preview(legacy.workOrderId).expect(200)).body).toMatchObject({ blockers: [], wipReconcile: { target: false, wipInputQty: 0, shortageQty: 75 } });

    // 연동 W/O — 추적 시스템이 세운 계획(created_automatically) 아래 W/O.
    const plan = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: fx.wip.ids.planAbc1 } });
    const tracking = await prisma.production_plan.create({ data: {
      production_order_id: plan.production_order_id, plan_no: `${fx.prefix}-${fx.run}-PPT${fx.wip.next()}`, plan_date: plan.plan_date, planned_qty: 100,
      uom_id: plan.uom_id, bom_id: plan.bom_id, routing_id: plan.routing_id, status_code: 'CONFIRMED', created_automatically: true,
    } });
    const wo = await prisma.work_order.create({ data: {
      work_order_no: `${fx.prefix}-${fx.run}-WOT${fx.wip.next()}`, production_plan_id: tracking.production_plan_id, routing_operation_id: fx.wip.operations.abc1_20,
      item_id: fx.wip.ids.itemAbc, order_qty: 10, uom_id: fx.uom, status_code: 'PLANNED', production_line_id: fx.wip.ids.line,
      default_wip_location_id: fx.wip.ids.location, default_fg_location_id: fx.wip.ids.location, default_scrap_location_id: fx.wip.ids.location,
    } });
    await fx.wip.release(wo.work_order_id, 10).expect(200);
    await fx.wip.backdateRelease(wo.work_order_id);
    const [slot] = await fx.wip.slots(wo.work_order_id);
    await fx.result(wo.work_order_id, slot.lot_id, 10, AT(6)).expect(201);
    expect((await fx.preview(wo.work_order_id).expect(200)).body).toMatchObject({ trackingSystem: true, wipReconcile: { target: false }, blockers: [] });
  });

  it('Q13·US2-6·FR-005 — 자동 러너는 반제품 투입 부족 W/O 를 건너뛰고(warn), 목록 consumptionMismatch=true 에 칩 WIP_INPUT_SHORTAGE · 자재 불일치가 먼저', async () => {
    const { s1, s2 } = await semis();
    const short = await op20([[s1, 60]]);
    expect((await fx.close(short.workOrderId)).status).toBe(200);
    // 자재 B 를 더 내보내 자재 불일치도 있는 W/O — 칩은 자재 불일치가 먼저다.
    const both = await op20([[s2, 10]]);
    await fx.issue((await fx.materialLot('B')).lotId, 5, both.workOrderId, AT(2));
    expect((await fx.close(both.workOrderId)).status).toBe(200);

    const runner = new WorkOrderAutoFinalizeRunner(true, prisma, { acquire: async () => true, release: async () => undefined }, app.get(WorkOrderFinalizeService));
    const warn = jest.spyOn((runner as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    try {
      const closedAt = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: short.workOrderId } })).closed_at as Date;
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: HANOI }).format(closedAt);
      const later = new Date(`${day}T05:00:00.000Z`);
      later.setUTCDate(later.getUTCDate() + 3);
      await runner.tick(later, [fx.wip.ids.plant]);
      expect(await prisma.work_order_final_close.count({ where: { work_order_id: short.workOrderId } })).toBe(0);
      expect(warn.mock.calls.map(([message]) => message).find((message) => message.includes(`W/O ${String(short.workOrderId)}`)))
        .toContain('소모 대조 막힘(WIP_INPUT_SHORTAGE)');
    } finally {
      warn.mockRestore();
    }
    const list = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
      .query({ productionPlanId: Number(fx.wip.ids.planAbc1), consumptionMismatch: true, size: 200 }).expect(200);
    const chips = new Map((list.body.items as { workOrderId: number; consumptionBlockCode?: string }[]).map((row) => [row.workOrderId, row.consumptionBlockCode]));
    expect([chips.get(Number(short.workOrderId)), chips.get(Number(both.workOrderId))]).toEqual(['WIP_INPUT_SHORTAGE', 'CONSUMPTION_MISMATCH']);
  });

  describe('POP 마감 안내 — W/O 단건 withWipReconcile (FR-008d · R-11)', () => {
    const detail = (workOrderId: bigint, query: Record<string, unknown> = { withWipReconcile: true }) =>
      fx.http().get(`/api/production/work-orders/${workOrderId}`).query(query).set('Cookie', fx.cookie);

    it('Q33·US2-9 — wipReconcileResult 가 미리보기 wipReconcile 과 같은 값이고, POP 단말(그 공정 실적 입력)도 읽는다 · 플래그가 없으면 키가 없다', async () => {
      const { s1 } = await semis();
      const { workOrderId } = await op20([[s1, 60]]);

      const response = await detail(workOrderId).expect(200);

      expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}')(response.body)).toBe(true);
      expect(response.body.wipReconcileResult).toEqual((await fx.preview(workOrderId).expect(200)).body.wipReconcile);
      expect(response.body.wipReconcileResult).toMatchObject({ target: true, producedQty: 75, wipInputQty: 60, shortageQty: 15 });
      expect((await detail(workOrderId, {}).expect(200)).body).not.toHaveProperty('wipReconcileResult');
      const pop = await fx.pop(`RS-${fx.wip.next()}`, { can_input_result: true }, fx.wip.ids.p20);
      const read = await fx.asPop(fx.http().get(`/api/production/work-orders/${workOrderId}`).query({ withWipReconcile: true }), pop).expect(200);
      expect(read.body.wipReconcileResult).toMatchObject({ target: true, shortageQty: 15 });
    });

    it('Q33 — 배포 전 W/O 는 target false, 첫 공정은 null(안내 없음)', async () => {
      const legacy = await op20([]);
      await prisma.work_order.update({ where: { work_order_id: legacy.workOrderId }, data: { wip_reconcile: false } });
      expect((await detail(legacy.workOrderId).expect(200)).body.wipReconcileResult).toMatchObject({ target: false });
      const first = await fx.released('abc1_10', 10, 1);
      expect((await detail(first.workOrderId).expect(200)).body.wipReconcileResult).toBeNull();
    });
  });
});
