/**
 * 피처 017 이야기 1·2·6 — 투입·실적 단말 분리와 최종 마감 일괄 매칭(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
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

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('피처 017 최종 마감 매칭 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCM17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  describe('US6 투입 스캔을 쓰지 않는 공정', () => {
    it('Q17·US6-4·FR-028·018 Q21 자재 투입 스캔 끔 공정 W/O — W/O 응답 materialInputManaged=false, 자재 투입 400 「이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다」', async () => {
      const { workOrderId } = await fx.released('q_10', 100, 1);
      const detail = await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200);
      expect(detail.body.materialInputManaged).toBe(false);
      const lot = await fx.materialLot('B');
      const response = await fx.consume(workOrderId, lot, 10, AT(1)).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({
        field: 'workOrderId', code: 'STATE_LOCKED', message: '이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다',
      })]);
      expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId } })).toBe(0);
      // 018 배포 전 W/O(wip_reconcile=false)는 반제품 투입도 막는다 — 옛 자동 연결로 잇는다(K-2). 016 ABC 공정 20 은 스캔 미사용이다.
      const abc20 = await fx.released('abc1_20', 100, 1);
      await prisma.work_order.update({ where: { work_order_id: abc20.workOrderId }, data: { wip_reconcile: false } });
      const wip = await prisma.lot.create({ data: {
        lot_no: `${fx.prefix}-${fx.run}-W${randomUUID().slice(0, 4)}`, item_id: fx.wip.ids.itemAbc, lot_type_code: 'WIP', plant_id: fx.wip.ids.plant,
        initial_qty: 100, uom_id: fx.uom, source_type_code: 'WORK_ORDER', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
      } });
      const wipInput = await fx.consume(abc20.workOrderId, { lotId: wip.lot_id, itemId: wip.item_id }, 5, AT(1, 10)).expect(400);
      expect(wipInput.body.errors[0].message).toBe('배포 전 W/O라 반제품은 자재 사용을 확정할 때 앞 공정에서 자동으로 잇습니다');
    });
  });

  describe('US1 생산 실행·투입·실적을 서로 다른 단말에서', () => {
    it('Q1·US1-1·US1-2·US1-3·SC-001 단말 A 작업 시작, B 투입·C 실적을 실적 → 투입 → 실적 → 투입 순으로 — 모두 201, 실적 때 계보 0줄', async () => {
      const { workOrderId, slots } = await fx.released('x_10', 100, 2);
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'RELEASED' } });
      const n = fx.wip.next();
      const a = await fx.pop(`Q1A-${n}`, { can_start_work: true });
      const b = await fx.pop(`Q1B-${n}`, { can_input_material: true });
      const c = await fx.pop(`Q1C-${n}`, { can_input_result: true });
      const session = await fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), a)
        .send({ workOrderId: Number(workOrderId), startedAt: AT(0, 30) }).expect(201);
      expect(session.body.workSessionId).toEqual(expect.any(Number));
      const [lot1, lot2] = [await fx.issuedLot(workOrderId, 120, AT(0, 40)), await fx.issuedLot(workOrderId, 100, AT(0, 40))];
      const input = (lot: { lotId: bigint; itemId: bigint }, qty: number, at: string) =>
        fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), b)
          .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: at });
      const result = (lotId: bigint, at: string) =>
        fx.asPop(fx.http().post('/api/production/production-results').set('Idempotency-Key', randomUUID()), c)
          .send({ workOrderId: Number(workOrderId), uomId: Number(fx.uom), resultSourceCode: 'MANUAL', occurredAt: at, goodQty: 100, lotAllocations: [{ lotId: Number(lotId), allocatedQty: 100 }] });

      const responses = [
        await result(slots[0].lot_id, AT(1)),
        await input(lot1, 120, AT(2)),
        await result(slots[1].lot_id, AT(3)),
        await input(lot2, 100, AT(0, 50)),
      ];
      expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201]);
      // FR-002 늦은 투입에 경고 칸이 없다 — 투입 응답은 지금 모양 그대로다.
      expect(responses[1].body).not.toHaveProperty('warnings');
      expect(await fx.relationsOf(workOrderId)).toEqual([]);
    });

    it('Q1·US1-1·SC-001 단말 A 가 연 세션을 B 투입이 싣는다(P-02-03 의 열린 세션 하나) — 201·투입 행 세션 칸이 그 세션, 다른 W/O 세션은 401', async () => {
      const { workOrderId } = await fx.released('x_10', 100, 1);
      const { workOrderId: otherWorkOrderId } = await fx.released('x_10', 100, 1);
      const n = fx.wip.next();
      const a = await fx.pop(`Q1SA-${n}`, { can_start_work: true });
      const b = await fx.pop(`Q1SB-${n}`, { can_input_material: true });
      const start = (id: bigint) => fx.asPop(fx.http().post('/api/production/work-sessions').set('Idempotency-Key', randomUUID()), a)
        .send({ workOrderId: Number(id), startedAt: AT(0, 30) }).expect(201);
      const sessionId = (await start(workOrderId)).body.workSessionId as number;
      const otherSessionId = (await start(otherWorkOrderId)).body.workSessionId as number;
      const lot = await fx.issuedLot(workOrderId, 10, AT(0, 40));
      const input = (workSessionId: number) =>
        fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), b)
          .send({ workOrderId: Number(workOrderId), workSessionId, itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: 10, uomId: Number(fx.uom), occurredAt: AT(1) });

      const saved = await input(sessionId).expect(201);
      const row = await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(saved.body.materialConsumptionId) } });
      expect(row.work_session_id).toBe(BigInt(sessionId));
      const rejected = await input(otherSessionId).expect(401);
      expect(rejected.body.errors[0].message).toBe('단말 인증 범위 밖입니다.');
      expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId } })).toBe(1);
    });

    it('US1-4 그 공정에 배정되지 않은 단말 — 지금처럼 401(단말 범위 밖)', async () => {
      const { workOrderId } = await fx.released('x_10', 100, 1);
      const other = await prisma.process.findFirstOrThrow({ where: { process_id: fx.wip.ids.p20 } });
      const n = fx.wip.next();
      const pop = await fx.pop(`U14-${n}`, {});
      await prisma.terminal_process.updateMany({ where: { terminal_id: pop.terminalId }, data: { process_id: other.process_id, can_input_material: true } });
      const lot = await fx.materialLot('A');
      await fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), pop)
        .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: 1, uomId: Number(fx.uom), occurredAt: AT(1) })
        .expect(401);
    });
  });

  describe('US2 최종 마감하면 자재 LOT 과 생산 LOT 이 이어진다', () => {
    it('Q2·US2-1·US2-3·SC-002 A-LOT1 120(반납 20)·A-LOT2 100 투입, P1·P2 각 100 → 최종 마감 → P1 ← A-LOT1 100, P2 ← A-LOT2 100', async () => {
      const { workOrderId, slots } = await fx.released('x_10', 100, 2);
      const [lot1, lot2] = [await fx.materialLot('A'), await fx.materialLot('A')];
      await fx.issue(lot1.lotId, 120, workOrderId, AT(0, 10));
      await fx.issue(lot2.lotId, 100, workOrderId, AT(0, 20));
      await fx.consume(workOrderId, lot1, 120, AT(1)).expect(201);
      await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
      await fx.consume(workOrderId, lot2, 100, AT(3)).expect(201);
      await fx.result(workOrderId, slots[1].lot_id, 100, AT(4)).expect(201);
      const returned = await fx.returnLot(lot1.lotId, 20).expect(201);
      expect(returned.body.lines[0]).toMatchObject({ workOrderId: Number(workOrderId), attributionCode: 'AUTO_LATEST_ISSUE' });

      const response = await fx.finalize(workOrderId);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ statusCode: 'CLOSED', finalizeMethodCode: 'MANUAL', matchedRelationCount: 2, finalizedAt: expect.any(String) });
      expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}:finalize')(response.body)).toBe(true);
      expect(await fx.matches(workOrderId)).toEqual([
        // 피처 020 — 자재는 출고 순서(A-LOT1 120 − 반납 20 → A-LOT2 100).
        [slots[0].lot_id, lot1.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
        [slots[1].lot_id, lot2.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      ]);
      const [first] = await fx.relationsOf(workOrderId);
      expect(first).toMatchObject({
        relation_type_code: 'CONSUMED', source_event_type_code: 'WORK_ORDER_FINAL_CLOSE', source_event_id: workOrderId,
        trace_accuracy_code: 'ESTIMATED', material_uom_id: fx.uom, uom_id: fx.uom,
      });
      expect(Number(first.relation_qty)).toBe(100);
      const row = await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
      expect(row).toMatchObject({ method_code: 'MANUAL', matched_relation_count: 2, finalized_by: fx.wip.ids.userId });
    });

    it('Q2·US2-3 A-LOT1 100·A-LOT2 80 출고(쓴 양 180), 실적 90·90 → P1 ← A-LOT1 90, P2 ← A-LOT1 10·A-LOT2 80', async () => {
      const { workOrderId, slots } = await fx.released('x_10', 100, 2);
      const [lot1, lot2] = [await fx.materialLot('A'), await fx.materialLot('A')];
      await fx.consume(workOrderId, lot1, 100, AT(1)).expect(201);
      await fx.consume(workOrderId, lot2, 80, AT(2)).expect(201);
      // 대조가 맞게(피처 020) — 실적 180 = 기대 A 180.
      await fx.result(workOrderId, slots[0].lot_id, 90, AT(3)).expect(201);
      await fx.result(workOrderId, slots[1].lot_id, 90, AT(4)).expect(201);
      expect((await fx.finalize(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
      expect(await fx.matches(workOrderId)).toEqual([
        [slots[0].lot_id, lot1.lotId, 90, 'FINAL_CLOSE_ISSUE_ORDER'],
        [slots[1].lot_id, lot1.lotId, 10, 'FINAL_CLOSE_ISSUE_ORDER'],
        [slots[1].lot_id, lot2.lotId, 80, 'FINAL_CLOSE_ISSUE_ORDER'],
      ]);
    });

    it('Q3·US2-2 경계 LOT — A-LOT1 150, P1 100·P2 50 → A-LOT1 이 P1 100·P2 50 둘 다', async () => {
      const { workOrderId, slots } = await fx.released('x_10', 75, 2);
      await prisma.lot.update({ where: { lot_id: slots[0].lot_id }, data: { initial_qty: 100 } });
      const lot1 = await fx.materialLot('A');
      await fx.consume(workOrderId, lot1, 150, AT(1)).expect(201);
      await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
      await fx.result(workOrderId, slots[1].lot_id, 50, AT(3)).expect(201);
      expect((await fx.finalize(workOrderId)).status).toBe(200);
      expect(await fx.matches(workOrderId)).toEqual([
        [slots[0].lot_id, lot1.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
        [slots[1].lot_id, lot1.lotId, 50, 'FINAL_CLOSE_ISSUE_ORDER'],
      ]);
    });
  });

  describe('US6 투입 스캔을 쓰지 않는 공정의 매칭', () => {
    it('Q18·US6-1·SC-006 품목 Q — B 출고 두 번(시각 순)·반납·실적 → 출고 순서 매칭(쓴 양 = 출고 − 반납), 다른 W/O 출고는 재료가 아니다(W/O 요청 경로만 — 보충은 W/O 가 없다)', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 75, 2);
      await prisma.lot.update({ where: { lot_id: slots[0].lot_id }, data: { initial_qty: 100 } });
      const [b1, b2, b3] = [await fx.materialLot('B'), await fx.materialLot('B'), await fx.materialLot('B')];
      await fx.issue(b2.lotId, 60, workOrderId, AT(2));
      await fx.issue(b1.lotId, 100, workOrderId, AT(1));
      const otherWorkOrder = await fx.released('q_10', 50, 1);
      await fx.issue(b3.lotId, 50, otherWorkOrder.workOrderId, AT(1, 30));
      await fx.returnLot(b2.lotId, 10).expect(201);
      await fx.result(workOrderId, slots[0].lot_id, 100, AT(3)).expect(201);
      await fx.result(workOrderId, slots[1].lot_id, 50, AT(4)).expect(201);

      const preview = await fx.preview(workOrderId).expect(200);
      expect(preview.body.materials).toEqual([expect.objectContaining({
        itemId: Number(fx.ids.itemB), expectedQty: 150, issuedQty: 160, returnedQty: 10, actualQty: 150, diffQty: 0, judgement: 'MATCH',
      })]);
      expect((await fx.finalize(workOrderId)).status).toBe(200);
      expect(await fx.matches(workOrderId)).toEqual([
        [slots[0].lot_id, b1.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
        [slots[1].lot_id, b2.lotId, 50, 'FINAL_CLOSE_ISSUE_ORDER'],
      ]);
    });

    it('US6-2·US1-3 출고 없는 BOM 자재 — 피처 020 부터 모자람으로 막힌다(기대 100 · 실제 0)', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      await fx.result(workOrderId, slots[0].lot_id, 100, AT(1)).expect(201);
      const preview = await fx.preview(workOrderId).expect(200);
      expect(preview.body.materials).toEqual([expect.objectContaining({ itemId: Number(fx.ids.itemB), expectedQty: 100, issuedQty: 0, actualQty: 0, diffQty: -100, judgement: 'SHORTAGE' })]);
      const response = await fx.finalize(workOrderId);
      expect([response.status, response.body.code]).toEqual([409, 'FINAL_CLOSE_BLOCKED']);
    });

    it('Q19·US6-3·FR-018·018 SC-008 ABC 공정 10 S1 100·S2 100, 공정 20(스캔 미사용 · 018 배포 전 W/O) T1 90·T2 60 → T1 ← S1 90, T2 ← S1 10·S2 50(앞 공정 반제품)', async () => {
      const op10 = await fx.released('abc1_10', 100, 2);
      await fx.result(op10.workOrderId, op10.slots[0].lot_id, 100, AT(1)).expect(201);
      await fx.result(op10.workOrderId, op10.slots[1].lot_id, 100, AT(2)).expect(201);
      const op20 = await fx.released('abc1_20', 75, 2);
      await prisma.lot.update({ where: { lot_id: op20.slots[0].lot_id }, data: { initial_qty: 90 } });
      // 018 배포 전 W/O(wip_reconcile=false) — 옛 자동 연결 규칙 그대로다(018 FR-007·SC-008). 배포 뒤 W/O 는 반제품 투입으로만 잇는다(test/wip-reconcile).
      await prisma.work_order.update({ where: { work_order_id: op20.workOrderId }, data: { wip_reconcile: false } });
      await prisma.work_order_dependency.create({ data: { predecessor_work_order_id: op10.workOrderId, successor_work_order_id: op20.workOrderId } });
      await fx.result(op20.workOrderId, op20.slots[0].lot_id, 90, AT(3)).expect(201);
      await fx.result(op20.workOrderId, op20.slots[1].lot_id, 60, AT(4)).expect(201);

      const preview = await fx.preview(op20.workOrderId).expect(200);
      // US1-6 반제품은 대조하지 않는다(NOT_RECONCILED) — 막힘 없음.
      expect(preview.body.materials).toEqual([expect.objectContaining({ itemId: Number(fx.wip.ids.itemAbc), actualQty: 150, judgement: 'NOT_RECONCILED' })]);
      expect(preview.body.blockers).toEqual([]);
      expect((await fx.finalize(op20.workOrderId)).status).toBe(200);
      expect(await fx.matches(op20.workOrderId)).toEqual([
        [op20.slots[0].lot_id, op10.slots[0].lot_id, 90, 'FINAL_CLOSE_WIP_CHAIN'],
        [op20.slots[1].lot_id, op10.slots[0].lot_id, 10, 'FINAL_CLOSE_WIP_CHAIN'],
        [op20.slots[1].lot_id, op10.slots[1].lot_id, 50, 'FINAL_CLOSE_WIP_CHAIN'],
      ]);
    });
  });
});
