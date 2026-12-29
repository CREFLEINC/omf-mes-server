/**
 * 피처 020 — 대조가 맞아야 최종 마감(omf-all-around#370). 시험 이름 앞의 ID 는 verification.md · quickstart.md · state-model.md 의 것이다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다(시뮬레이터 S2·S6 과 같은 비).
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
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const MISMATCH = '자재 수량이 실적과 맞지 않습니다. 남는 자재는 반납하거나 사용 후 폐기로, 모자란 자재는 채움으로 맞춘 뒤 자재 사용을 확정해 주세요.';
const UNCONFIRMED = (lotNos: string) => `투입 확인이 안 된 자재 LOT이 있습니다. 사용하지 않았으면 반납하거나 폐기하고, 사용했으면 투입 확인을 해 주세요. (${lotNos})`;
const NOT_RECEIVED = (lotNos: string) => `창고가 아직 받지 않은 반납이 있습니다. 창고에서 반납을 받거나 현장 반납을 취소한 뒤 자재 사용을 확정해 주세요. (${lotNos})`;

describe('피처 020 최종 마감 소모 대조 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCR20');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);

  /** X W/O — A-LOT 들을 출고(시각 순)하고 `scan` 인 LOT 은 출고량만큼 투입 스캔, 실적 P1·P2 각 100, POP 마감(정상). */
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
    return { workOrderId, slots, lots: issued };
  }

  it('Q5·US1-2·FR-004·SC-001 A 출고 220 · 기대 200 → 409 FINAL_CLOSE_BLOCKED CONSUMPTION_MISMATCH(남음 20) · 미리보기 남음 20 · 「마감하고 최종 마감」이면 마감도 되돌린다', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 100 }]);
    const preview = await fx.preview(wo.workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body).toMatchObject({ reconcileTarget: true, trackingSystem: false, blockers: ['CONSUMPTION_MISMATCH'] });
    expect(preview.body.materials).toEqual([expect.objectContaining({
      itemId: Number(fx.itemA), uomCode: 'EA', expectedQty: 200, issuedQty: 220, returnedQty: 0, scrappedQty: 0, filledQty: 0, actualQty: 220, diffQty: 20, judgement: 'SURPLUS',
    })]);
    expect(preview.body.lots.map((lot: { lotNo: string }) => lot.lotNo)).toEqual([wo.lots[1].lotNo, wo.lots[0].lotNo]);
    const blocked = await fx.finalize(wo.workOrderId);
    expect(blocked.status).toBe(409);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}:finalize', 409)(blocked.body)).toBe(true);
    expect([blocked.body.code, blocked.body.message, blocked.body.meta])
      .toEqual(['FINAL_CLOSE_BLOCKED', MISMATCH, { reasons: [{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: 20, judgement: 'SURPLUS' }] }] }]);
    expect(await prisma.work_order_final_close.count({ where: { work_order_id: wo.workOrderId } })).toBe(0);
    expect(await fx.relationsOf(wo.workOrderId)).toEqual([]);

    const open = await closedWorkOrder([{ qty: 120 }, { qty: 100 }], { close: false });
    expect((await fx.finalize(open.workOrderId)).status).toBe(409);
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: open.workOrderId } });
    expect([row.status_code, row.closed_at]).toEqual(['IN_PROGRESS', null]);
  });

  it('Q6·US1-1·US2-2·US2-3·I-2·I-3·I-4 A-LOT2 현장 반납 15 + 사용 후 폐기 5 → 최종 마감, 계보 = 출고 순서 − 덜기 · 품목 합 200', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 100 }]);
    const [a1, a2] = wo.lots;
    await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a2.lotId), qty: 15 }).expect(201);
    await adjust(wo.workOrderId, { kind: 'SCRAP', lotId: Number(a2.lotId), qty: 5, reason: '공정 중 오염' }).expect(201);
    const preview = await fx.preview(wo.workOrderId).expect(200);
    expect(preview.body.materials[0]).toMatchObject({ returnedQty: 15, scrappedQty: 5, actualQty: 200, diffQty: 0, judgement: 'MATCH' });
    expect([preview.body.blockers, preview.body.returnNotReceivedLotNos, preview.body.issueCancelPendingLotNos]).toEqual([['RETURN_NOT_RECEIVED'], [a2.lotNo], []]);
    await fx.returnLot(a2.lotId, 15, AT(4)).expect(201);
    const received = (await fx.preview(wo.workOrderId).expect(200)).body;
    expect([received.blockers, received.returnNotReceivedLotNos]).toEqual([[], []]);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect(await fx.matches(wo.workOrderId)).toEqual([
      [wo.slots[0].lot_id, a1.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, a1.lotId, 20, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, a2.lotId, 80, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
    const total = (await fx.relationsOf(wo.workOrderId)).reduce((acc, row) => acc + Number(row.material_qty), 0);
    expect(total).toBe(200);
  });

  it('US1-5 화면을 연 뒤 다른 사람이 현장 반납을 등록하면 서버가 다시 세어 막는다(모자람 25 — 허용 20 을 넘는다)', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 80 }]);
    expect((await fx.preview(wo.workOrderId).expect(200)).body.blockers).toEqual([]);
    await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(wo.lots[1].lotId), qty: 25 }).expect(201);
    const blocked = await fx.finalize(wo.workOrderId);
    expect([blocked.status, blocked.body.meta.reasons]).toEqual([409, [{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: -25, judgement: 'SHORTAGE' }] }, { code: 'RETURN_NOT_RECEIVED', lotNos: [wo.lots[1].lotNo] }]]);
  });

  it('Q9·US6-5·US6-6·I-10·S6 A-LOT2 스캔 없음 → 409 INPUT_UNCONFIRMED(A-LOT2) → 투입 확인(사유) → 최종 마감, 계보는 출고 순서', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 80, scan: false }]);
    const [a1, a2] = wo.lots;
    const preview = await fx.preview(wo.workOrderId).expect(200);
    expect(preview.body.blockers).toEqual(['INPUT_UNCONFIRMED']);
    expect(preview.body.lots[0]).toMatchObject({ lotNo: a2.lotNo, inputState: 'NONE', inputRequired: true });
    const blocked = await fx.finalize(wo.workOrderId);
    expect([blocked.status, blocked.body.message, blocked.body.meta]).toEqual([409, UNCONFIRMED(a2.lotNo), { reasons: [{ code: 'INPUT_UNCONFIRMED', lotNos: [a2.lotNo] }] }]);
    await adjust(wo.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(a2.lotId), reason: '스캔 누락' }).expect(201);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect(await fx.matches(wo.workOrderId)).toEqual([
      [wo.slots[0].lot_id, a1.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, a1.lotId, 20, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, a2.lotId, 80, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('Q10·US6-7 스캔 안 된 A-LOT2 를 모두 반납하면 투입 확인 대상에서 빠지고, 대신 대조가 모자람으로 막는다', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 80, scan: false }]);
    await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(wo.lots[1].lotId), qty: 80 }).expect(201);
    const blocked = await fx.finalize(wo.workOrderId);
    expect(blocked.body.meta.reasons).toEqual([
      { code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: -80, judgement: 'SHORTAGE' }] }, { code: 'RETURN_NOT_RECEIVED', lotNos: [wo.lots[1].lotNo] },
    ]);
    expect((await fx.preview(wo.workOrderId).expect(200)).body.lots[0]).toMatchObject({ remainingQty: 0, inputRequired: false });
  });

  it('Q11·US6-8·US3-1 채움 LOT 은 스캔 없이 투입 확인된 것(FILLED) — 채움 덩이가 계보 끝에 든다', async () => {
    const wo = await closedWorkOrder([{ qty: 190 }]);
    const a3 = await fx.materialLot('A');
    await fx.stock(a3.lotId, 30);
    await adjust(wo.workOrderId, { kind: 'FILL', lotId: Number(a3.lotId), qty: 10 }).expect(201);
    const preview = await fx.preview(wo.workOrderId).expect(200);
    expect(preview.body.lots.find((lot: { lotId: number }) => lot.lotId === Number(a3.lotId))).toMatchObject({ issuedQty: 0, filledQty: 10, inputState: 'FILLED', inputRequired: false });
    expect(preview.body.materials[0]).toMatchObject({ filledQty: 10, actualQty: 200, judgement: 'MATCH' });
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect(await fx.matches(wo.workOrderId)).toEqual([
      [wo.slots[0].lot_id, wo.lots[0].lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, wo.lots[0].lotId, 90, 'FINAL_CLOSE_ISSUE_ORDER'],
      [wo.slots[1].lot_id, a3.lotId, 10, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('두 사유 함께 — 남음 20 과 투입 확인 안 된 LOT 을 한 응답에 싣고, 베트남어도 이유마다 옮긴다', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 100, scan: false }]);
    const blocked = await fx.finalize(wo.workOrderId);
    expect(blocked.body.meta.reasons.map((reason: { code: string }) => reason.code)).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);
    expect(blocked.body.message).toBe(`${MISMATCH} ${UNCONFIRMED(wo.lots[1].lotNo)}`);
    // 이어 붙인 문구도 이유마다 베트남어로 나간다 — 통째로는 번역표에 없어 한국어가 섞인다.
    const vi = await fx.finalize(wo.workOrderId, {}, fx.cookie, 'vi');
    expect(vi.body.message).toBe('Số lượng vật tư không khớp với kết quả. Vật tư thừa hãy trả lại hoặc hủy vật tư sau khi dùng, vật tư thiếu hãy bù bằng «Bổ sung», '
      + `rồi chốt vật tư đã dùng. Có LOT vật tư chưa xác nhận nạp. Nếu chưa dùng thì hãy trả lại hoặc hủy vật tư, nếu đã dùng thì hãy «Xác nhận nạp». (${wo.lots[1].lotNo})`);
  });

  it('Q17 BOM 단위를 재고 단위로 바꿀 수 없으면 409 CONSUMPTION_MISMATCH UOM_UNCONVERTIBLE · 미리보기 기대 null', async () => {
    const wo = await closedWorkOrder([{ qty: 200 }]);
    const box = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'BOX' } });
    const component = await prisma.bom_component.findFirstOrThrow({ where: { component_item_id: fx.itemA, routing_operation_id: fx.wip.operations.x_10 } });
    await prisma.bom_component.update({ where: { bom_component_id: component.bom_component_id }, data: { uom_id: box.uom_id } });
    try {
      expect((await fx.preview(wo.workOrderId).expect(200)).body.materials[0]).toMatchObject({ expectedQty: null, diffQty: null, judgement: 'UOM_UNCONVERTIBLE' });
      const blocked = await fx.finalize(wo.workOrderId);
      expect(blocked.body.meta.reasons).toEqual([{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: null, judgement: 'UOM_UNCONVERTIBLE' }] }]);
    } finally {
      await prisma.bom_component.update({ where: { bom_component_id: component.bom_component_id }, data: { uom_id: component.uom_id } });
    }
  });

  it('Q16·FR-017a 020 전 배포 W/O(consumption_reconcile=false) 는 대조·투입 확인 없이 최종 마감, 자재 매칭은 출고 순서(쓴 양 = 출고 − 반납)', async () => {
    const wo = await closedWorkOrder([{ qty: 120 }, { qty: 100, scan: false }], { close: false });
    // 마감 불변 트리거 — 마감 «전»에 칸을 바꾼다(배포 전 W/O 를 흉내 낸다).
    await prisma.work_order.update({ where: { work_order_id: wo.workOrderId }, data: { consumption_reconcile: false } });
    expect((await fx.close(wo.workOrderId)).status).toBe(200);
    expect((await fx.preview(wo.workOrderId).expect(200)).body).toMatchObject({ reconcileTarget: false, blockers: [] });
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect((await fx.matches(wo.workOrderId)).map(([, lot, qty, method]) => [lot, qty, method])).toEqual([
      // 쓴 양 220 을 생산 수량 비(100:100)로 — P1 ← A-LOT1 110, P2 ← A-LOT1 10·A-LOT2 100.
      [wo.lots[0].lotId, 110, 'FINAL_CLOSE_ISSUE_ORDER'], [wo.lots[0].lotId, 10, 'FINAL_CLOSE_ISSUE_ORDER'], [wo.lots[1].lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('Q14·US5-3·FR-018 목록 consumptionMismatch=true — 마감·최종 마감 안 됨·대조 대상·(불일치 ∨ 투입 확인 안 됨)만, 쪽·총계가 맞다', async () => {
    const mismatch = await closedWorkOrder([{ qty: 120 }, { qty: 100 }]);
    const unconfirmed = await closedWorkOrder([{ qty: 120 }, { qty: 80, scan: false }]);
    const matched = await closedWorkOrder([{ qty: 200 }]);
    const running = await closedWorkOrder([{ qty: 120 }, { qty: 100 }], { close: false });
    const list = async (query: Record<string, unknown>) => {
      const response = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
        .query({ productionPlanId: Number(fx.wip.ids.planX), size: 200, ...query }).expect(200);
      const items = response.body.items as { workOrderId: number; consumptionBlockCode?: string }[];
      return { ids: items.map((row) => row.workOrderId), blocks: new Map(items.map((row) => [row.workOrderId, row.consumptionBlockCode])), total: response.body.page.total };
    };
    const yes = await list({ consumptionMismatch: true });
    expect(yes.ids).toEqual(expect.arrayContaining([Number(mismatch.workOrderId), Number(unconfirmed.workOrderId)]));
    expect(yes.ids).not.toContain(Number(matched.workOrderId));
    expect(yes.ids).not.toContain(Number(running.workOrderId));
    expect(yes.total).toBe(yes.ids.length);
    expect([yes.blocks.get(Number(mismatch.workOrderId)), yes.blocks.get(Number(unconfirmed.workOrderId))]).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);
    const no = await list({ consumptionMismatch: false, statusCode: 'CLOSED', finalized: false });
    expect(no.ids).toContain(Number(matched.workOrderId));
    expect(no.ids).not.toContain(Number(mismatch.workOrderId));
    expect(no.blocks.get(Number(matched.workOrderId))).toBeUndefined();
    const paged = await list({ consumptionMismatch: true, size: 1 });
    expect([paged.ids.length, paged.total]).toEqual([1, yes.total]);
  });

  it('창고가 안 받은 반납(사용자 결정 2026-12-20) — 일부만 받으면 409 RETURN_NOT_RECEIVED(LOT 번호), 다 받거나 남은 현장 반납을 취소하면 풀린다', async () => {
    const wo = await closedWorkOrder([{ qty: 230 }]);
    const [lot] = wo.lots;
    await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 20 }).expect(201);
    const rest = await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 10 }).expect(201);
    await fx.returnLot(lot.lotId, 20, AT(4)).expect(201);
    const blocked = await fx.finalize(wo.workOrderId);
    expect(blocked.status).toBe(409);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}:finalize', 409)(blocked.body)).toBe(true);
    expect([blocked.body.code, blocked.body.message, blocked.body.meta])
      .toEqual(['FINAL_CLOSE_BLOCKED', NOT_RECEIVED(lot.lotNo), { reasons: [{ code: 'RETURN_NOT_RECEIVED', lotNos: [lot.lotNo] }] }]);
    // 현장 반납을 취소하면 반납 막힘은 없고, 그 10 이 남은 자재로 잡힌다(모자람이 아니라 남음이라 폐기·반납으로 맞춘다).
    await fx.http().post(`/api/production/work-orders/${wo.workOrderId}/close-adjustments/${rest.body.adjustmentId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send().expect(200);
    expect((await fx.preview(wo.workOrderId).expect(200)).body.blockers).toEqual(['CONSUMPTION_MISMATCH']);
    await fx.returnLot(lot.lotId, 10, AT(5)).expect(201);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
  });

  it('창고가 안 받은 반납은 대조하지 않는 W/O(재작업 등)도 막고 「소모 불일치」 목록에 나온다', async () => {
    const wo = await closedWorkOrder([{ qty: 220 }], { close: false });
    await prisma.work_order.update({ where: { work_order_id: wo.workOrderId }, data: { consumption_reconcile: false } });
    await adjust(wo.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(wo.lots[0].lotId), qty: 20 }).expect(201);
    expect((await fx.close(wo.workOrderId)).status).toBe(200);
    expect((await fx.finalize(wo.workOrderId)).body.meta.reasons).toEqual([{ code: 'RETURN_NOT_RECEIVED', lotNos: [wo.lots[0].lotNo] }]);
    const listed = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
      .query({ productionPlanId: Number(fx.wip.ids.planX), size: 200, consumptionMismatch: true }).expect(200);
    const row = (listed.body.items as { workOrderId: number; consumptionBlockCode?: string }[]).find((item) => item.workOrderId === Number(wo.workOrderId));
    expect(row?.consumptionBlockCode).toBe('RETURN_NOT_RECEIVED');
    await fx.returnLot(wo.lots[0].lotId, 20, AT(4)).expect(201);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
  });

  it('자재 반납 허용 10%(사용자 결정 2026-12-10) — 기대 200 이면 모자람 20 까지 판정 SHORTAGE 그대로 최종 마감되고, 21 은 409', async () => {
    const within = await closedWorkOrder([{ qty: 200 }]);
    await adjust(within.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(within.lots[0].lotId), qty: 20 }).expect(201);
    await fx.returnLot(within.lots[0].lotId, 20, AT(4)).expect(201);
    const preview = await fx.preview(within.workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body.blockers).toEqual([]);
    expect(preview.body.materials).toEqual([expect.objectContaining({ expectedQty: 200, actualQty: 180, diffQty: -20, judgement: 'SHORTAGE', toleranceQty: 20 })]);
    expect((await fx.finalize(within.workOrderId)).status).toBe(200);

    const over = await closedWorkOrder([{ qty: 200 }]);
    await adjust(over.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(over.lots[0].lotId), qty: 21 }).expect(201);
    expect((await fx.finalize(over.workOrderId)).status).toBe(409);
  });
});
