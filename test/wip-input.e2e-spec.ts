/**
 * 피처 016 반제품 투입 — `POST /production/material-consumptions` 가 반제품(WIP) LOT 을 같은 품목·바로 앞 공정·남은 수량으로
 * 받고(R-3), 다음 공정 실적이 계보를 잇는다(omf-all-around#359). 바탕은 `support/wip-lot-fixture.ts`.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator, Operation, WipLotFixture } from './support/wip-lot-fixture';

const PRODUCED_AT = '2026-11-25T01:00:00.000Z';
const INPUT_AT = '2026-11-25T02:00:00.000Z';
const NEXT_RESULT_AT = '2026-11-25T03:00:00.000Z';

describe('반제품 투입 (피처 016, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'WIPIN');
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  /** 앞 공정 W/O 를 배포하고 실적 `qty` 를 그 반제품 LOT 에 배분한다 — PQC 기준이 없어 실적 뒤 정상이다. */
  async function semi(operation: Operation = 'abc1_10', qty = 100): Promise<{ lotId: bigint; itemId: bigint; workOrderId: bigint }> {
    const { workOrderId, lots } = await fx.releasedWorkOrder(operation, qty, qty);
    await fx.result(workOrderId, lots[0].lot_id, qty, PRODUCED_AT).expect(201);
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lots[0].lot_id } });
    expect([lot.lot_type_code, lot.status_code]).toEqual(['WIP', 'NORMAL']);
    return { lotId: lot.lot_id, itemId: lot.item_id, workOrderId };
  }

  it('US2-1·Q7 — 공정 20 W/O 에 반제품 S1(실적 100) 60 투입 → 201, BOM 줄 없음, 남은 40', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 100, 100);

    const response = await fx.consume(workOrderId, s1, 60, INPUT_AT).expect(201);

    expect(response.body).toMatchObject({ workOrderId: Number(workOrderId), lotId: Number(s1.lotId), itemId: Number(fx.ids.itemAbc), inputQty: 60 });
    expect(response.body).not.toHaveProperty('bomComponentId');
    const row = await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(response.body.materialConsumptionId) } });
    expect(row.bom_component_id).toBeNull();
    // 실제 사용 공정은 투입 W/O 의 공정(P20)이다 — 자재 투입과 같다.
    expect(row.actual_use_process_id).toBe(fx.ids.p20);
    const lot = await fx.getLot(s1.lotId).expect(200);
    expect(lot.body.lot).toMatchObject({ wipProducedQty: 100, wipRemainingQty: 40 });
  });

  // 피처 017 — 실적은 계보를 만들지 않고 최종 마감이 투입 스캔 순서로 잇는다(FR-004). 최종 마감은 서비스로 부른다(마감 흐름은 017 e2e 가 본다).
  it('US2-2·Q8·FR-012 — 공정 20 실적은 계보를 만들지 않고, 최종 마감이 S1 → S2 계보(CONSUMED)를 잇는다', async () => {
    const s1 = await semi();
    const op20 = await fx.releasedWorkOrder('abc1_20', 100, 100);
    await fx.consume(op20.workOrderId, s1, 100, INPUT_AT).expect(201);

    await fx.result(op20.workOrderId, op20.lots[0].lot_id, 100, NEXT_RESULT_AT).expect(201);
    expect(await prisma.lot_relation.count({ where: { target_lot_id: op20.lots[0].lot_id } })).toBe(0);

    await prisma.$transaction((tx) => app.get(WorkOrderFinalizeService).finalizeWithin(tx, op20.workOrderId, 'AUTO'));
    const relations = await prisma.lot_relation.findMany({ where: { target_lot_id: op20.lots[0].lot_id } });
    expect(relations.map((relation) => [relation.source_lot_id, relation.relation_type_code, relation.allocation_method_code, Number(relation.material_qty)]))
      .toEqual([[s1.lotId, 'CONSUMED', 'FINAL_CLOSE_INPUT_ORDER', 100]]);
    expect(op20.lots[0].lot_type_code).toBe('WIP');
  });

  it('US2-3·Q9·FR-009 — 공정 30 W/O 에 공정 10 반제품은 400 「이 W/O 의 앞 공정 반제품이 아닙니다.」', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.releasedWorkOrder('abc1_30', 10, 10);

    const response = await fx.consume(workOrderId, s1, 10, INPUT_AT).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: '이 W/O 의 앞 공정 반제품이 아닙니다.' })]);
  });

  it('US2-3·Q9·FR-009 — 첫 공정(10) W/O 는 같은 품목 반제품도 400 앞 공정 문구다', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.releasedWorkOrder('abc1_10', 10, 10);

    const response = await fx.consume(workOrderId, s1, 10, INPUT_AT).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: '이 W/O 의 앞 공정 반제품이 아닙니다.' })]);
  });

  it('US2-3·Q9 — 다른 품목의 반제품은 400 「다른 품목의 반제품입니다.」', async () => {
    const other = await semi('oth_10', 10);
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 10, 10);

    const response = await fx.consume(workOrderId, other, 10, INPUT_AT).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: '다른 품목의 반제품입니다.' })]);
  });

  it.each([
    ['검사 대기', 'INSPECTION_PENDING', false],
    ['보류(의심 보류 — 검사 대기로 옮기고 보류 행이 선다)', 'INSPECTION_PENDING', true],
    ['불량', 'DEFECTIVE', false],
  ])('US2-4·Q10·FR-010 — %s 반제품은 400 지금 상태 문구다', async (_name, status, held) => {
    const s1 = await semi();
    await prisma.lot.update({ where: { lot_id: s1.lotId }, data: { status_code: status } });
    if (held) {
      await prisma.lot_hold.create({ data: {
        lot_id: s1.lotId, reason_code: 'SUSPECT', status_code: 'HELD', target_lot_status_code: status, held_at: new Date(), held_by: fx.ids.userId,
      } });
    }
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 10, 10);

    const response = await fx.consume(workOrderId, s1, 10, INPUT_AT).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID', message: '투입할 수 없는 상태의 LOT 입니다.' })]);
  });

  it('US2-5·Q11·FR-011 — 남은 40 에 50 은 409 WIP_QTY_EXCEEDED · meta 에 남은 40·실적 100', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 100, 100);
    await fx.consume(workOrderId, s1, 60, INPUT_AT).expect(201);

    const response = await fx.consume(workOrderId, s1, 50, INPUT_AT).expect(409);

    expect(response.body).toEqual({
      errors: [expect.objectContaining({ field: 'inputQty', code: 'WIP_QTY_EXCEEDED', message: '남은 수량을 넘습니다 (남은 40)' })],
      meta: { remainingQty: 40, producedQty: 100, chainedQty: 0, adjustedQty: 0 },
    });
    expect(contractValidator('production-02생산실행.json', 'POST /production/material-consumptions', 409)(response.body)).toBe(true);
    // 남은 만큼은 들어간다 — 부분 투입이 허용된다(사용자 결정 2026-11-25).
    await fx.consume(workOrderId, s1, 40, INPUT_AT).expect(201);
    expect((await fx.getLot(s1.lotId).expect(200)).body.lot.wipRemainingQty).toBe(0);
  });

  it('반제품 LOT 과 다른 단위는 400 uomId — 단위를 안 보고 빼면 남은 수량이 틀어진다', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 100, 100);
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.ids.uom } } });

    const response = await fx.consumeOnly(workOrderId, s1, 10, INPUT_AT).send({ uomId: Number(other.uom_id) }).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'uomId', code: 'INVALID', message: 'LOT 의 단위로 투입하세요.' })]);
    // 100 이 그대로 남아 있다.
    await fx.consumeOnly(workOrderId, s1, 100, INPUT_AT).expect(201);
  });

  it('US2-5·Q11·FR-011 — 남은 50 에 두 단말이 동시에 30·30 → 하나만 201, 하나는 409', async () => {
    const s1 = await semi('abc1_10', 50);
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 100, 100);

    const responses = await Promise.all([fx.consume(workOrderId, s1, 30, INPUT_AT), fx.consume(workOrderId, s1, 30, INPUT_AT)]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(responses.find((response) => response.status === 409)?.body.meta).toEqual({ remainingQty: 20, producedQty: 50, chainedQty: 0, adjustedQty: 0 });
    expect(await prisma.material_consumption.count({ where: { lot_id: s1.lotId } })).toBe(1);
  });

  it('Q12·FR-009 — 같은 공정 마스터를 쓰는 다른 생산계획(다른 Rev) 공정 20 W/O 에 남은 S1 → 201', async () => {
    const s1 = await semi();
    const rev1 = await fx.releasedWorkOrder('abc1_20', 100, 100);
    await fx.consume(rev1.workOrderId, s1, 70, INPUT_AT).expect(201);
    const rev2 = await fx.releasedWorkOrder('abc2_20', 100, 100);

    await fx.consume(rev2.workOrderId, s1, 30, INPUT_AT).expect(201);

    expect((await fx.getLot(s1.lotId).expect(200)).body.lot.wipRemainingQty).toBe(0);
  });

  it('US2-7·Q15 — 공정 20 이 투입 없이 실적을 올리면 201 이고 계보가 없다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('abc1_20', 10, 10);

    await fx.result(workOrderId, lots[0].lot_id, 10, NEXT_RESULT_AT).expect(201);

    expect(await prisma.lot_relation.count({ where: { target_lot_id: lots[0].lot_id } })).toBe(0);
  });

  it('FR-007 — 배포 전 PRODUCTION 중간 공정 LOT 을 다음 공정에 투입하면 지금처럼 400 「자재 명세에 없는 품목입니다.」', async () => {
    const legacy = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-LEGACY`, item_id: fx.ids.itemAbc, lot_type_code: 'PRODUCTION', plant_id: fx.ids.plant,
      initial_qty: 10, uom_id: fx.ids.uom, source_type_code: 'WORK_ORDER', source_id: await fx.plannedWorkOrder('abc1_10', 10),
      status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE', work_order_lot_seq: 1,
    } });
    const { workOrderId } = await fx.releasedWorkOrder('abc1_20', 10, 10);

    const response = await fx.consume(workOrderId, { lotId: legacy.lot_id, itemId: fx.ids.itemAbc }, 10, INPUT_AT).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'itemId', code: 'INVALID', message: '자재 명세에 없는 품목입니다.' })]);
  });

  it('SC-005 — 1공정 자재 투입은 지금처럼 BOM 줄로 받는다', async () => {
    const { workOrderId } = await fx.releasedWorkOrder('abc1_10', 10, 10);
    const material = await fx.materialLot();

    const response = await fx.consume(workOrderId, { lotId: material, itemId: fx.ids.itemA }, 999, INPUT_AT).expect(201);

    // 자재에는 수량 한도가 없다 — 반제품 규칙이 자재 흐름에 새지 않는다.
    expect(response.body.bomComponentId).toEqual(expect.any(Number));
  });

  describe('MES 관리 끈 공정(사용자 2026-12-16)', () => {
    const managed = (operation: Operation, value: boolean) =>
      prisma.routing_operation.update({ where: { routing_operation_id: fx.operations[operation] }, data: { mes_managed: value } });

    it('바로 앞 공정은 꺼진 공정을 건너뛴다 — 20 을 끄면 공정 30 W/O 가 공정 10 반제품을 201 로 받는다', async () => {
      const s1 = await semi();
      await managed('abc1_20', false);
      try {
        const { workOrderId } = await fx.releasedWorkOrder('abc1_30', 10, 10);

        await fx.consume(workOrderId, s1, 10, INPUT_AT).expect(201);
      } finally {
        await managed('abc1_20', true);
      }
    });

    it('뒤 공정 30 을 끄면 공정 20 이 마지막이라 그 W/O LOT 은 제품 LOT(PRODUCTION)이다', async () => {
      await managed('abc1_30', false);
      try {
        const { lots } = await fx.releasedWorkOrder('abc1_20', 10, 10);

        expect(lots[0].lot_type_code).toBe('PRODUCTION');
      } finally {
        await managed('abc1_30', true);
      }
    });
  });
});

/**
 * 피처 018 반제품 투입 필수 — 「자재 투입 스캔」 끔 공정은 자재만 막고 반제품 대조 대상 W/O 의 반제품은 받는다(FR-004·015 · K-2),
 * 투입 길(`inputPathCode`)이 남는다(FR-009c). 바탕은 `support/final-close-fixture.ts`(품목 ABC 공정 20 이 끔이다).
 */
describe('반제품 투입 필수 — 자재 투입 스캔 끔·투입 길 (피처 018 S2, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WIPIN18');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공정 10 반제품 하나(실적 `qty`). */
  async function semi(qty = 100): Promise<{ lotId: bigint; itemId: bigint }> {
    const { workOrderId, slots } = await fx.released('abc1_10', qty, 1);
    await fx.result(workOrderId, slots[0].lot_id, qty, PRODUCED_AT).expect(201);
    return { lotId: slots[0].lot_id, itemId: fx.wip.ids.itemAbc };
  }
  const input = (workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }, qty: number, extra: Record<string, unknown> = {}) =>
    fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: INPUT_AT, ...extra });
  const remaining = async (lotId: bigint) => (await fx.wip.getLot(lotId).expect(200)).body.lot.wipRemainingQty as number;

  it('Q21·US4-1·FR-015 — 끔 공정 W/O 에 그 W/O 로 출고된 자재 LOT 은 400 「이 공정은 자재 투입 스캔을 쓰지 않습니다 — …」', async () => {
    const { workOrderId } = await fx.released('abc1_20', 100, 1);
    const material = await fx.issuedLot(workOrderId, 50, INPUT_AT);

    const response = await input(workOrderId, material, 10).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({
      field: 'workOrderId', code: 'STATE_LOCKED', message: '이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다',
    })]);
  });

  it('US4-2·FR-004·FR-009c — 끔 공정 대조 대상 W/O 에 반제품은 016 규칙대로 201, 길 없으면 SCAN 으로 남는다', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.released('abc1_20', 100, 1);
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).wip_reconcile).toBe(true);

    const response = await input(workOrderId, s1, 60).expect(201);

    expect(response.body).toMatchObject({ inputPathCode: 'SCAN', workerId: Number(fx.wip.ids.workerId) });
    expect(response.body).not.toHaveProperty('bomComponentId');
    expect(await remaining(s1.lotId)).toBe(40);
    // 016 규칙(같은 품목·바로 앞 공정·남은 한도)은 그대로다.
    await input(workOrderId, s1, 41).expect(409);
  });

  it('Q15·K-2 — 배포 전 W/O(wipReconcile=false)의 끔 공정은 반제품도 400 「배포 전 작업지시라 …」', async () => {
    const s1 = await semi();
    const { workOrderId } = await fx.released('abc1_20', 100, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { wip_reconcile: false } });

    const response = await input(workOrderId, s1, 10).expect(400);

    expect(response.body.errors).toEqual([expect.objectContaining({
      field: 'workOrderId', code: 'STATE_LOCKED', message: '배포 전 W/O라 반제품은 자재 사용을 확정할 때 앞 공정에서 자동으로 잇습니다',
    })]);
  });

  it('Q23·US4-4 — 켬 공정 W/O 의 자재는 020 그대로(그 W/O 로 출고된 LOT 만), 반제품도 받는다', async () => {
    const { workOrderId } = await fx.released('abc2_20', 100, 1);
    const issued = await fx.issuedLot(workOrderId, 20, INPUT_AT);
    await input(workOrderId, issued, 5).expect(201);
    const loose = await fx.materialLot('A');
    expect((await input(workOrderId, loose, 5).expect(400)).body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID' });
    await input(workOrderId, await semi(), 5).expect(201);
  });

  it('US4-3·FR-015 — 끔 공정 W/O 의 출고 LOT 은 투입 확인 대상이 아니다(issued-lots inputRequired 없음)', async () => {
    const { workOrderId } = await fx.released('abc1_20', 100, 1);
    await fx.issuedLot(workOrderId, 50, INPUT_AT);

    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);

    expect(response.body.items).toHaveLength(1);
    expect(response.body.items.every((row: { inputRequired: boolean }) => !row.inputRequired)).toBe(true);
  });

  it('Q25·US5-3·FR-009c — inputPathCode LIST 로 넣으면 기록 길 LIST, 남은 수량이 스캔과 같게 준다 · ADMIN_CONFIRM·다른 값은 400', async () => {
    const s2 = await semi(40);
    const { workOrderId } = await fx.released('abc1_20', 100, 1);

    const response = await input(workOrderId, s2, 15, { inputPathCode: 'LIST' }).expect(201);

    expect(response.body.inputPathCode).toBe('LIST');
    expect((await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(response.body.materialConsumptionId) } })).input_path_code).toBe('LIST');
    expect(await remaining(s2.lotId)).toBe(25);
    for (const code of ['ADMIN_CONFIRM', 'OTHER']) {
      const rejected = await input(workOrderId, s2, 1, { inputPathCode: code }).expect(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'inputPathCode' });
    }
    expect(await remaining(s2.lotId)).toBe(25);
  });

  it('Q28·FR-002·SC-004 — 두 POP 이 남은 25 인 반제품에 20·20 을 동시에 → 하나 201·하나 409, 남은 5', async () => {
    const s2 = await semi(25);
    const { workOrderId } = await fx.released('abc1_20', 100, 1);
    const n = fx.wip.next();
    const [a, b] = [await fx.pop(`IA-${n}`, { can_input_material: true }, fx.wip.ids.p20), await fx.pop(`IB-${n}`, { can_input_material: true }, fx.wip.ids.p20)];
    const pop = (terminal: typeof a, path: string) => fx.asPop(fx.http().post('/api/production/material-consumptions').set('Idempotency-Key', randomUUID()), terminal)
      .send({ workOrderId: Number(workOrderId), itemId: Number(s2.itemId), lotId: Number(s2.lotId), inputQty: 20, uomId: Number(fx.uom), occurredAt: INPUT_AT, inputPathCode: path });

    const responses = await Promise.all([pop(a, 'SCAN'), pop(b, 'LIST')]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await remaining(s2.lotId)).toBe(5);
  });
});
