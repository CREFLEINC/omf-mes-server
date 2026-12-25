/**
 * 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — `GET /production/work-orders/{workOrderId}/result-check` 가 이 양품을 저장하면
 * W/O 양품 누계가 얼마가 되고 지시를 얼마나 넘는지 낸다. 저장하지 않고, 넘어도 등록을 막지 않는다.
 * 픽스처: X(공정 x_10 · P10) — 지시 100 · 생산 LOT 하나(100).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('실적 저장 전 초과 확인 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `RCK${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const validate = contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/result-check');
  const url = (workOrderId: bigint) => `/api/production/work-orders/${workOrderId}/result-check`;
  const check = (workOrderId: bigint, query: Record<string, number | string>) => fx.http().get(url(workOrderId)).query(query).set('Cookie', fx.cookie);
  async function checked(workOrderId: bigint, query: Record<string, number | string>) {
    const { body } = await check(workOrderId, query).expect(200);
    expect(validate(body)).toBe(true);
    return body as Record<string, unknown>;
  }
  const correct = (resultId: number, goodQty: number) => fx.http().post(`/api/production/production-results/${resultId}:correct`)
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY', goodQty });

  describe('자재 확보 확인', () => {
    const process = () => ({ process_id: fx.wip.ids.p10 });
    const scanMode = (enabled: boolean) => prisma.routing_operation.update({
      where: { routing_operation_id: fx.wip.operations.x_10 }, data: { material_input_managed: enabled },
    });
    beforeAll(async () => {
      await prisma.process.update({ where: process(), data: { material_ready_required: true } });
    });
    afterAll(async () => {
      await prisma.process.update({ where: process(), data: { material_ready_required: false } });
    });

    async function issued() {
      const { workOrderId } = await fx.released('x_10', 500, 1);
      const lot = await fx.issuedLot(workOrderId, 500, AT(0));
      const shortage = async (goodQty: number, purpose?: 'START') =>
        (await checked(workOrderId, purpose ? { goodQty, purpose } : { goodQty })).materialShortage;
      return { workOrderId, lot, shortage };
    }

    it('출고 500 중 스캔한 양만 인정하고 현장 반납 뒤에는 잔량까지만 인정한다', async () => {
      const { workOrderId, lot, shortage } = await issued();
      expect(await shortage(200)).toMatchObject({ basis: 'INPUT_SCAN', items: [{ heldQty: 0, shortageQty: 200 }] });
      expect(await shortage(200, 'START')).toEqual({ basis: 'HELD', items: [] });
      await scanMode(false);
      try {
        expect(await shortage(600)).toMatchObject({ basis: 'HELD', items: [{ heldQty: 500, shortageQty: 100 }] });
      } finally {
        await scanMode(true);
      }
      await fx.consume(workOrderId, lot, 300, AT(1)).expect(201);
      expect(await shortage(200)).toEqual({ basis: 'INPUT_SCAN', items: [] });
      expect(await shortage(400)).toMatchObject({ items: [{ heldQty: 300, shortageQty: 100 }] });
      await fx.consume(workOrderId, lot, 200, AT(2)).expect(201);
      await prisma.work_order_close_adjustment.create({ data: {
        work_order_id: workOrderId, lot_id: lot.lotId, item_id: lot.itemId, created_by: fx.wip.ids.userId,
        kind_code: 'FIELD_RETURN', qty: 300, uom_id: fx.uom,
      } });
      await fx.issuedLot(workOrderId, 100, AT(3));
      expect(await shortage(400)).toMatchObject({ items: [{ heldQty: 200, shortageQty: 200 }] });
    });

    it('스캔 없는 관리자 확인 LOT 잔량과 별도 LOT 채움을 합산한다', async () => {
      const { workOrderId, lot, shortage } = await issued();
      const fill = await fx.materialLot('A');
      const common = { work_order_id: workOrderId, item_id: lot.itemId, created_by: fx.wip.ids.userId };
      await prisma.work_order_close_adjustment.createMany({ data: [
        { ...common, lot_id: lot.lotId, kind_code: 'INPUT_CONFIRM', reason_text: '스캔 누락' },
        { ...common, lot_id: fill.lotId, kind_code: 'FILL', qty: 20, uom_id: fx.uom, stock_posted: false },
      ] });
      expect(await shortage(600)).toMatchObject({ basis: 'INPUT_SCAN', items: [{ heldQty: 520, shortageQty: 80 }] });
    });

    it('취소·정정 전 투입을 빼고 정정본을 LOT 단위로 환산한다', async () => {
      const { workOrderId, lot, shortage } = await issued();
      const kg = await prisma.uom.findUniqueOrThrow({ where: { uom_code: 'KG' } });
      await prisma.item_uom_conversion.create({ data: {
        item_id: lot.itemId, from_uom_id: kg.uom_id, to_uom_id: fx.uom, conversion_rate: 10, effective_from: new Date('2026-01-01'),
      } });
      const scan = (qty: number, status: string, corrects?: bigint) => prisma.material_consumption.create({ data: {
        consumption_no: randomUUID(), idempotency_key: randomUUID(), work_order_id: workOrderId, lot_id: lot.lotId,
        item_id: lot.itemId, worker_id: fx.wip.ids.workerId, occurred_at: new Date(AT(1)), consumption_type_code: 'NORMAL',
        input_qty: qty, uom_id: corrects ? kg.uom_id : fx.uom, status_code: status, corrects_consumption_id: corrects,
      } });
      await scan(100, 'CANCELLED');
      const original = await scan(200, 'REGISTERED');
      await scan(3, 'REGISTERED', original.material_consumption_id);
      expect(await shortage(100)).toMatchObject({ items: [{ heldQty: 30, shortageQty: 70 }] });
    });
  });

  /** 지시 100 에 양품 90 을 올린 W/O. */
  async function ninety() {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const result = await fx.result(workOrderId, slots[0].lot_id, 90, AT(1)).expect(201);
    return { workOrderId, resultId: Number(result.body.productionResultId) };
  }

  it('지시 100 · 누계 90 — 10 은 정상, 11 은 1 초과, 0 은 미달이고 아무것도 저장하지 않는다', async () => {
    const { workOrderId } = await ninety();
    // 첫 공정이라 반제품 셈은 없다(결함 9 — result-check-wip.e2e).
    expect(await checked(workOrderId, { goodQty: 10 })).toEqual({ orderQty: 100, goodQty: 90, projectedGoodQty: 100, overQty: 0, completionJudgmentCode: 'NORMAL', wipReconcile: null, materialShortage: null });
    expect(await checked(workOrderId, { goodQty: 11 })).toEqual({ orderQty: 100, goodQty: 90, projectedGoodQty: 101, overQty: 1, completionJudgmentCode: 'OVER', wipReconcile: null, materialShortage: null });
    expect(await checked(workOrderId, { goodQty: 0 })).toMatchObject({ projectedGoodQty: 90, overQty: 0, completionJudgmentCode: 'UNDER' });
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  it('작업 시작 확인은 자재 대조가 없으면 그대로 null 이고 START 외의 값은 받지 않는다', async () => {
    const { workOrderId } = await ninety();
    const original = await checked(workOrderId, { goodQty: 11 });
    expect(await checked(workOrderId, { goodQty: 11, purpose: 'START' })).toEqual(original);
    await check(workOrderId, { goodQty: 11, purpose: 'END' }).expect(400);
  });

  it('정정 — 고칠 실적의 지금 양품을 빼고 새 값을 더한다(90 → 95 미달 · 90 → 120 은 20 초과)', async () => {
    const { workOrderId, resultId } = await ninety();
    expect(await checked(workOrderId, { goodQty: 95, productionResultId: resultId })).toMatchObject({ goodQty: 90, projectedGoodQty: 95, overQty: 0, completionJudgmentCode: 'UNDER' });
    expect(await checked(workOrderId, { goodQty: 120, productionResultId: resultId })).toMatchObject({ projectedGoodQty: 120, overQty: 20, completionJudgmentCode: 'OVER' });
  });

  it('정정한 실적은 정정본만 센다 — 원본을 고치려 하면 정정 저장과 같은 400 STATE_LOCKED, 정정본은 받는다', async () => {
    const { workOrderId, resultId } = await ninety();
    const corrected = await correct(resultId, 80).expect(201);
    expect(await checked(workOrderId, { goodQty: 0 })).toMatchObject({ goodQty: 80, projectedGoodQty: 80 });
    const refused = await check(workOrderId, { goodQty: 95, productionResultId: resultId }).expect(400);
    const saved = await correct(resultId, 95).expect(400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'productionResultId', code: 'STATE_LOCKED', message: saved.body.errors[0].message })]);
    expect(await checked(workOrderId, { goodQty: 105, productionResultId: Number(corrected.body.productionResultId) }))
      .toMatchObject({ goodQty: 80, projectedGoodQty: 105, overQty: 5 });
  });

  it('다른 W/O 의 실적을 주면 400 INVALID — 그 W/O 의 누계로 잘못 셈하지 않는다', async () => {
    const own = await ninety();
    const other = await ninety();
    const { body } = await check(own.workOrderId, { goodQty: 10, productionResultId: other.resultId }).expect(400);
    expect(body.errors).toEqual([expect.objectContaining({ field: 'productionResultId', code: 'INVALID' })]);
  });

  it('POP — 그 공정 매핑에 「실적 입력」이 켜진 단말은 부르고, 「자재 투입」만 켜진 단말은 401', async () => {
    const { workOrderId } = await ninety();
    const result = await fx.pop(`R-${fx.wip.next()}`, { can_input_result: true });
    const { body } = await fx.asPop(fx.http().get(url(workOrderId)).query({ goodQty: 50 }), result).expect(200);
    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({ projectedGoodQty: 140, overQty: 40, completionJudgmentCode: 'OVER' });
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    await fx.asPop(fx.http().get(url(workOrderId)).query({ goodQty: 50 }), input).expect(401);
  });
});
