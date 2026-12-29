/**
 * 피처 018 관리자 반제품 투입 확인 — `POST /production/work-orders/{workOrderId}/wip-inputs` 가 W-02-05 최종 마감 구역에서 빠진 반제품 투입을
 * POP 투입과 같은 기록(길 ADMIN_CONFIRM · 작업자 없음 · 계정·사유)으로 메우고, 그 뒤 최종 마감이 투입 순서(관리자 확인은 뒤)로 잇는다
 * (FR-006·008b·008c · K-1). 바탕은 `support/final-close-fixture.ts`.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };

describe('관리자 반제품 투입 확인 (피처 018 S3, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WIPCF');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  async function semis(): Promise<{ s1: Lot; s2: Lot }> {
    const { workOrderId, slots } = await fx.released('abc1_10', 60, 2);
    await fx.result(workOrderId, slots[0].lot_id, 60, AT(1)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 40, AT(1)).expect(201);
    const itemId = fx.wip.ids.itemAbc;
    return { s1: { lotId: slots[0].lot_id, itemId }, s2: { lotId: slots[1].lot_id, itemId } };
  }
  const scan = (workOrderId: bigint, lot: Lot, qty: number) =>
    fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: AT(3) });
  const confirm = (workOrderId: bigint, body: Record<string, unknown>, cookie = fx.cookie, key = randomUUID()) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/wip-inputs`).set('Cookie', cookie).set('Idempotency-Key', key).send(body);
  /** Q7 상태 — 공정 20(끔) W/O 에 S1 60 스캔, 실적 75(부족 15). */
  async function shortWorkOrder() {
    const lots = await semis();
    const { workOrderId, slots } = await fx.released('abc1_20', 75, 1);
    await scan(workOrderId, lots.s1, 60).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 75, AT(5)).expect(201);
    return { ...lots, workOrderId, t1: slots[0].lot_id };
  }
  const remaining = async (lotId: bigint) => (await fx.wip.getLot(lotId).expect(200)).body.lot.wipRemainingQty as number;

  it('Q9·US2-2 — 관리웹 후보(같은 품목·공정 10 반제품, 생산일 내림차순)에 S2(남은 40)가 있다', async () => {
    const { workOrderId, s2 } = await shortWorkOrder();
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/wip-candidates`).set('Cookie', fx.cookie).expect(200);
    expect(response.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ lotId: Number(s2.lotId), remainingQty: 40 })]));
  });

  it('Q10·US2-3·FR-006·FR-008c — S2 15 + 사유 → 201(ADMIN_CONFIRM · workerId null · remarks), 막힘 없음 → 최종 마감, 계보 S1 60 다음 S2 15, S2 남은 25', async () => {
    const { workOrderId, t1, s1, s2 } = await shortWorkOrder();

    const response = await confirm(workOrderId, { lotId: Number(s2.lotId), qty: 15, reason: '라벨 분실 — 현장 확인' }).expect(201);

    // 계약 모양 — terminalId 는 계약 required 인데 늘 빠진다(투입 전체의 기존 미정 · 문의 054). 그 밖은 맞아야 한다.
    const validate = contractValidator('production-02생산실행.json', 'POST /production/work-orders/{workOrderId}/wip-inputs', 201);
    validate(response.body);
    expect((validate.errors ?? []).filter((error) => error.params.missingProperty !== 'terminalId')).toEqual([]);
    expect(response.body).toMatchObject({ inputPathCode: 'ADMIN_CONFIRM', workerId: null, remarks: '라벨 분실 — 현장 확인', inputQty: 15, lotId: Number(s2.lotId) });
    const row = await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(response.body.materialConsumptionId) } });
    expect([row.worker_id, row.created_by, row.input_path_code]).toEqual([null, fx.wip.ids.userId, 'ADMIN_CONFIRM']);
    expect((await fx.preview(workOrderId).expect(200)).body).toMatchObject({ blockers: [], wipReconcile: { wipInputQty: 75, shortageQty: 0 } });
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect(await fx.matches(workOrderId)).toEqual([[t1, s1.lotId, 60, 'FINAL_CLOSE_INPUT_ORDER'], [t1, s2.lotId, 15, 'FINAL_CLOSE_INPUT_ORDER']].sort((a, b) => (a[1] < b[1] ? -1 : 1)));
    expect(await remaining(s2.lotId)).toBe(25);
  });

  it('Q14·US2-7 — 최종 마감된 W/O 는 관리자 확인·POP 투입 둘 다 400 STATE_LOCKED 「자재 사용이 확정된 W/O라 투입할 수 없습니다」', async () => {
    const { workOrderId, s2 } = await shortWorkOrder();
    await fx.markFinalized(workOrderId);

    const admin = await confirm(workOrderId, { lotId: Number(s2.lotId), qty: 5, reason: '확인' }).expect(400);
    const pop = await scan(workOrderId, s2, 5).expect(400);

    for (const body of [admin.body, pop.body]) {
      expect(body.errors[0]).toMatchObject({ field: 'workOrderId', code: 'STATE_LOCKED', message: '자재 사용이 확정된 W/O라 투입할 수 없습니다' });
    }
  });

  it('K-1 — 대조 대상이 아닌 W/O(배포 전)는 400 STATE_LOCKED 「반제품 대조 대상이 아닌 작업지시입니다」', async () => {
    const { s2 } = await semis();
    const { workOrderId } = await fx.released('abc2_20', 10, 1);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { wip_reconcile: false } });
    const response = await confirm(workOrderId, { lotId: Number(s2.lotId), qty: 5, reason: '확인' }).expect(400);
    expect(response.body.errors[0]).toMatchObject({ field: 'workOrderId', code: 'STATE_LOCKED', message: '반제품 대조 대상이 아닌 작업지시입니다' });
  });

  it('FR-008b — 사유 없음 400 REQUIRED · 수량 ≤ 0 400 RANGE · 반제품 아님·앞 공정 아님·정상 아님 400 INVALID · 남은 초과 409', async () => {
    const { workOrderId, s2 } = await shortWorkOrder();
    const lot = Number(s2.lotId);
    expect((await confirm(workOrderId, { lotId: lot, qty: 5, reason: '  ' }).expect(400)).body.errors[0]).toMatchObject({ field: 'reason', code: 'REQUIRED', message: '사유를 입력하세요' });
    expect((await confirm(workOrderId, { lotId: lot, qty: 0, reason: '확인' }).expect(400)).body.errors[0]).toMatchObject({ field: 'qty', code: 'RANGE' });
    const material = await fx.materialLot('A');
    expect((await confirm(workOrderId, { lotId: Number(material.lotId), qty: 5, reason: '확인' }).expect(400)).body.errors[0])
      .toMatchObject({ field: 'lotId', code: 'INVALID', message: '반제품 LOT 이 아닙니다.' });
    const op20 = await fx.released('abc1_20', 10, 1);
    await fx.result(op20.workOrderId, op20.slots[0].lot_id, 10, AT(5)).expect(201);
    expect((await confirm(workOrderId, { lotId: Number(op20.slots[0].lot_id), qty: 5, reason: '확인' }).expect(400)).body.errors[0])
      .toMatchObject({ field: 'lotId', code: 'INVALID', message: '이 W/O 의 앞 공정 반제품이 아닙니다.' });
    const { s1: defective } = await semis();
    await prisma.lot.update({ where: { lot_id: defective.lotId }, data: { status_code: 'DEFECTIVE' } });
    expect((await confirm(workOrderId, { lotId: Number(defective.lotId), qty: 5, reason: '확인' }).expect(400)).body.errors[0])
      .toMatchObject({ field: 'lotId', code: 'INVALID', message: '투입할 수 없는 상태의 LOT 입니다.' });
    const over = await confirm(workOrderId, { lotId: lot, qty: 41, reason: '확인' }).expect(409);
    expect(over.body.errors[0]).toMatchObject({ code: 'WIP_QTY_EXCEEDED', message: '남은 수량을 넘습니다 (남은 40)' });
  });

  it('FR-008b — W-02-05-FINAL 없는 계정 403 · POP 단말 401 · Idempotency-Key 재전송은 한 번만', async () => {
    const { workOrderId, s2 } = await shortWorkOrder();
    const body = { lotId: Number(s2.lotId), qty: 5, reason: '확인' };
    await confirm(workOrderId, body, fx.plainCookie).expect(403);
    const pop = await fx.pop(`CF-${fx.wip.next()}`, { can_input_material: true }, fx.wip.ids.p20);
    await fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/wip-inputs`).set('Idempotency-Key', randomUUID()), pop).send(body).expect(401);
    const key = randomUUID();
    const first = await confirm(workOrderId, body, fx.cookie, key).expect(201);
    const again = await confirm(workOrderId, body, fx.cookie, key).expect(201);
    expect(again.body.materialConsumptionId).toBe(first.body.materialConsumptionId);
    expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId, input_path_code: 'ADMIN_CONFIRM' } })).toBe(1);
  });

  it('Q28·FR-002·SC-004 — 관리자 확인과 POP 투입이 남은 25 에 20·20 동시 → 하나만 되고 남은 0 아래 없음', async () => {
    const { workOrderId, s2 } = await shortWorkOrder();
    await confirm(workOrderId, { lotId: Number(s2.lotId), qty: 15, reason: '확인' }).expect(201);
    const other = await fx.released('abc2_20', 100, 1);

    const responses = await Promise.all([
      confirm(workOrderId, { lotId: Number(s2.lotId), qty: 20, reason: '확인' }),
      scan(other.workOrderId, s2, 20),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await remaining(s2.lotId)).toBe(5);
  });
});
