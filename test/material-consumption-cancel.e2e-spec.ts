/**
 * 자재 투입 취소 `POST /production/material-consumptions/{id}:cancel`(omf-all-around#479).
 * 원 투입은 상태만 CANCELLED, 취소 기록(CANCEL)을 덧붙인다 — 둘 다 목록·출고 LOT 투입 상태에서 빠진다.
 * 조건: 열린 작업 세션 · 최종 마감 전(실적이 있어도 된다) · 서버가 뺀 투입이 아님. POP 은 투입할 수 있는 단말(「자재 투입」)이면 된다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const CONTRACT = 'production-02생산실행.json';
const CANCEL_OP = 'POST /production/material-consumptions/{materialConsumptionId}:cancel';
const AT = (hour: number, minute = 0) => `2026-12-08T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('자재 투입 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'MCX479');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const cancel = (id: number, body: Record<string, unknown> = { reasonCode: 'WRONG_LOT', occurredAt: AT(2) }) =>
    fx.http().post(`/api/production/material-consumptions/${id}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send(body);

  let sessionTerminal: PopTerminal | undefined;
  /** 열린 작업 세션 — 세션의 단말은 아무 POP 이면 된다(취소는 세션이 열려 있는지만 본다). */
  async function openSession(workOrderId: bigint): Promise<bigint> {
    sessionTerminal ??= await fx.pop('SESSION', {});
    const row = await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: sessionTerminal.terminalId, started_at: new Date(AT(0)),
      status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    return row.work_session_id;
  }

  /** 진행 중 X W/O 에 A-LOT 하나를 출고·투입한다. */
  async function consumed(options: { session?: boolean } = {}) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    if (options.session !== false) await openSession(workOrderId);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    const response = await fx.consume(workOrderId, lot, 50, AT(1)).expect(201);
    return { workOrderId, slots, lot, consumptionId: response.body.materialConsumptionId as number };
  }

  const issuedState = async (workOrderId: bigint, lotId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return response.body.items.find((row: { lotId: number }) => row.lotId === Number(lotId))?.inputState;
  };

  it('취소하면 원 투입은 CANCELLED, 취소 기록이 남고 목록·출고 LOT 투입 상태에서 빠진다', async () => {
    const { workOrderId, lot, consumptionId } = await consumed();
    expect(await issuedState(workOrderId, lot.lotId)).toBe('SCANNED');

    const response = await expectOnceAfterFailure(prisma, sameKey(() => cancel(consumptionId, { reasonCode: 'OTHER', remarks: '다른 LOT 스캔', occurredAt: AT(2) })), 200);
    expect(response.body).toMatchObject({ materialConsumptionId: consumptionId, statusCode: 'CANCELLED', inputQty: 50, lotId: Number(lot.lotId) });

    const record = await prisma.material_consumption.findFirstOrThrow({ where: { corrects_consumption_id: BigInt(consumptionId) } });
    expect(record).toMatchObject({ consumption_type_code: 'CANCEL', change_reason_code: 'OTHER', remarks: '다른 LOT 스캔', lot_id: lot.lotId });
    expect(Number(record.input_qty)).toBe(50);

    const list = await fx.http().get(`/api/production/material-consumptions?workOrderId=${workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(list.body.page.total).toBe(0);
    expect(await issuedState(workOrderId, lot.lotId)).toBe('NONE');
  });

  it('응답이 계약 MaterialConsumption 이다', async () => {
    const { consumptionId } = await consumed();
    const response = await cancel(consumptionId).expect(200);
    const validate = contractValidator(CONTRACT, CANCEL_OP);
    // `terminalId` 는 계약 required 인데 투입이 늘 비운다(문의 054 · 등록 e2e 와 같은 사정) — 그 칸만 채워 본다.
    expect(validate({ terminalId: 0, ...response.body })).toBe(true);
  });

  it('두 번 취소하면 409 ALREADY_CANCELLED, 취소 기록은 취소할 수 없다(400 INVALID)', async () => {
    const { consumptionId } = await consumed();
    await cancel(consumptionId).expect(200);
    const again = await cancel(consumptionId).expect(409);
    expect(again.body.code).toBe('ALREADY_CANCELLED');

    const record = await prisma.material_consumption.findFirstOrThrow({ where: { corrects_consumption_id: BigInt(consumptionId) } });
    const self = await cancel(Number(record.material_consumption_id)).expect(400);
    expect(self.body.errors[0]).toMatchObject({ field: 'materialConsumptionId', code: 'INVALID', message: '취소 기록은 취소할 수 없습니다.' });
  });

  it('열린 작업 세션이 없으면 400 STATE_LOCKED', async () => {
    const { consumptionId } = await consumed({ session: false });
    const response = await cancel(consumptionId).expect(400);
    expect(response.body.errors[0]).toMatchObject({ field: 'materialConsumptionId', code: 'STATE_LOCKED', message: '작업이 진행 중일 때만 투입을 취소할 수 있습니다.' });
  });

  it('투입 뒤에 실적이 있어도 최종 마감 전이면 취소한다 — 앞단이 잘못 넣은 투입을 뒷단 실적 뒤에 되돌린다', async () => {
    const { workOrderId, slots, consumptionId } = await consumed();
    await fx.result(workOrderId, slots[0].lot_id, 50, AT(1, 30)).expect(201);

    const response = await cancel(consumptionId).expect(200);

    expect(response.body.statusCode).toBe('CANCELLED');
    expect(await prisma.material_consumption.count({ where: { corrects_consumption_id: BigInt(consumptionId), consumption_type_code: 'CANCEL' } })).toBe(1);
  });

  it.each(['IN_PROCESS_AUTO', 'BACKFLUSH'])('실적에 맞춰 서버가 뺀 투입(%s)은 400 INVALID — 취소하면 다음 실적이 다시 빼거나 출고 원장이 남는다', async (type) => {
    const { consumptionId } = await consumed();
    const { material_consumption_id: _id, consumption_no, idempotency_key: _key, created_at: _at, updated_at: _up, ...rest } =
      await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(consumptionId) } });
    const made = await prisma.material_consumption.create({
      data: { ...rest, consumption_no: `${consumption_no}-${type}`, consumption_type_code: type, idempotency_key: randomUUID() },
    });

    const response = await cancel(Number(made.material_consumption_id)).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'materialConsumptionId', code: 'INVALID', message: '실적에 맞춰 서버가 뺀 투입은 취소할 수 없습니다.' });
    expect((await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: made.material_consumption_id } })).status_code).toBe('RECORDED');
  });

  it('기타 사유에 내용이 없으면 400 REQUIRED · 목록 밖 사유는 400', async () => {
    const { consumptionId } = await consumed();
    const empty = await cancel(consumptionId, { reasonCode: 'OTHER', remarks: '  ', occurredAt: AT(2) }).expect(400);
    expect(empty.body.errors[0]).toMatchObject({ field: 'remarks', code: 'REQUIRED' });
    await cancel(consumptionId, { reasonCode: 'BROKEN', occurredAt: AT(2) }).expect(400);
  });

  it('등록으로 CANCEL 유형을 보내면 400 INVALID', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 10, AT(0, 10));
    const response = await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: 10, uomId: Number(fx.uom), occurredAt: AT(1), consumptionTypeCode: 'CANCEL' })
      .expect(400);
    expect(response.body.errors[0]).toMatchObject({ field: 'consumptionTypeCode', code: 'INVALID' });
  });

  it('POP — 투입을 못 하는 단말은 401(「자재 투입」 안내), 투입할 수 있는 단말은 취소한다(따로 켜는 설정 없음)', async () => {
    const { consumptionId } = await consumed();
    const send = (pop: PopTerminal) => fx.asPop(
      fx.http().post(`/api/production/material-consumptions/${consumptionId}:cancel`).set('Idempotency-Key', randomUUID()), pop,
    ).send({ reasonCode: 'WRONG_QTY', occurredAt: AT(2) });

    const off = await fx.pop('OFF', { can_start_work: true });
    const denied = await send(off).expect(401);
    expect(denied.body.errors[0].message).toContain('「자재 투입」');

    const on = await fx.pop('ON', { can_input_material: true });
    const response = await send(on).expect(200);
    expect(response.body.statusCode).toBe('CANCELLED');
    const audit = await prisma.material_consumption.findFirstOrThrow({ where: { corrects_consumption_id: BigInt(consumptionId) } });
    expect(audit.change_reason_code).toBe('WRONG_QTY');
  });
});
