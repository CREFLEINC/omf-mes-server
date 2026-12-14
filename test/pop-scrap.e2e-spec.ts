/**
 * POP 폐기(사용자 결정 2026-12-12 · W/O 마감 재고 조정 개편 ③) — 「반납 가능」 POP 이 「남은 자재」 단계에서 사유 코드(SCRAP_REASON)를
 * 골라 사용 후 폐기를 등록한다. 웹은 자유 입력 사유로 지금처럼 등록한다. 폐기는 재고를 바꾸지 않고 남은 양·대조 실제 소모에서 빠진다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-11-25T${String(hour).padStart(2, '0')}:00:00.000Z`;
const CONTRACT = 'production-02생산실행.json';

describe('POP 폐기 — 사유 코드 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'POPSCR');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 자재 A 50 을 출고받은 W/O. */
  async function issued(): Promise<{ workOrderId: bigint; lotId: bigint }> {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0));
    return { workOrderId, lotId: lot.lotId };
  }
  const returner = () => fx.pop(`R-${fx.wip.next()}`, { can_return_material: true });
  const popAdjust = (pop: PopTerminal, workOrderId: bigint, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`), pop).set('Idempotency-Key', randomUUID()).send(body);
  const popCancel = (pop: PopTerminal, workOrderId: bigint, id: number) =>
    fx.asPop(fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${id}:cancel`), pop).set('Idempotency-Key', randomUUID()).send();
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const scrap = (lotId: bigint, qty: number, extra: Record<string, unknown>) => ({ kind: 'SCRAP', lotId: Number(lotId), qty, ...extra });
  const remaining = async (workOrderId: bigint, lotId: bigint) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200)).body.items
      .find((item: { lotId: number }) => item.lotId === Number(lotId));

  it('「반납 가능」 POP 이 사유 코드로 폐기하면 남은 양에서 빠지고 재고는 그대로이며, 응답·목록에 사유 코드와 이름이 나온다', async () => {
    const { workOrderId, lotId } = await issued();
    const pop = await returner();
    const stock = await prisma.inventory_balance.aggregate({ where: { lot_id: lotId }, _sum: { on_hand_qty: true } });

    const created = await popAdjust(pop, workOrderId, scrap(lotId, 7, { reasonCode: 'CONTAMINATED' })).expect(201);

    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}/close-adjustments', 201)(created.body)).toBe(true);
    expect(created.body).toMatchObject({ kind: 'SCRAP', qty: 7, reasonCode: 'CONTAMINATED', reasonName: '오염', terminalKindCode: 'POP' });
    expect(created.body).not.toHaveProperty('reason');
    expect(await remaining(workOrderId, lotId)).toMatchObject({ scrappedQty: 7, remainingQty: 43 });
    expect(await prisma.inventory_balance.aggregate({ where: { lot_id: lotId }, _sum: { on_hand_qty: true } })).toEqual(stock);
    const listed = (await fx.http().get(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).expect(200)).body.items;
    expect(listed).toEqual([expect.objectContaining({ adjustmentId: created.body.adjustmentId, reasonCode: 'CONTAMINATED', reasonName: '오염' })]);
  });

  it('POP 폐기에 사유 코드가 없거나 SCRAP_REASON 밖 값이면 400 이다 — 자유 입력 사유만으로는 안 된다', async () => {
    const { workOrderId, lotId } = await issued();
    const pop = await returner();

    const missing = await popAdjust(pop, workOrderId, scrap(lotId, 1, { reason: '오염' })).expect(400);
    expect(missing.body.errors[0]).toMatchObject({ field: 'reasonCode', code: 'INVALID', message: '폐기 사유를 고르세요' });
    const unknown = await popAdjust(pop, workOrderId, scrap(lotId, 1, { reasonCode: 'ITEM_CHANGE' })).expect(400);
    expect(unknown.body.errors[0]).toMatchObject({ field: 'reasonCode', code: 'INVALID' });
    expect((await remaining(workOrderId, lotId)).scrappedQty).toBe(0);
  });

  it('폐기가 아닌 종류에 reasonCode 를 넣으면 400 이다', async () => {
    const { workOrderId, lotId } = await issued();
    const pop = await returner();

    const refused = await popAdjust(pop, workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lotId), qty: 1, reasonCode: 'CONTAMINATED' }).expect(400);

    expect(refused.body.errors[0]).toMatchObject({ field: 'reasonCode', code: 'INVALID', message: '폐기 사유 코드는 폐기에만 적습니다' });
  });

  it('「반납 가능」이 아닌 POP 은 403 이고, 다른 단말이 등록한 폐기는 취소 403 · 자기 단말 것은 취소된다', async () => {
    const { workOrderId, lotId } = await issued();
    const input = await fx.pop(`I-${fx.wip.next()}`, { can_input_material: true });
    await popAdjust(input, workOrderId, scrap(lotId, 1, { reasonCode: 'DROPPED' })).expect(403);
    const pop = await returner();
    const other = await returner();
    const created = await popAdjust(pop, workOrderId, scrap(lotId, 2, { reasonCode: 'DROPPED' })).expect(201);

    const notMine = await popCancel(other, workOrderId, created.body.adjustmentId).expect(403);
    expect(notMine.body.errors[0].message).toBe('이 단말이 등록한 기록만 취소할 수 있습니다');
    await popCancel(pop, workOrderId, created.body.adjustmentId).expect(200);
    expect((await remaining(workOrderId, lotId)).scrappedQty).toBe(0);
  });

  it('웹 계정은 자유 입력 사유만으로 폐기된다(지금처럼) · 사유 코드로도 된다', async () => {
    const { workOrderId, lotId } = await issued();

    const free = await adjust(workOrderId, scrap(lotId, 3, { reason: '공정 중 오염' })).expect(201);
    expect(free.body).toMatchObject({ reason: '공정 중 오염' });
    expect(free.body).not.toHaveProperty('reasonCode');
    const coded = await adjust(workOrderId, scrap(lotId, 2, { reasonCode: 'DEGRADED', reason: '습기' })).expect(201);
    expect(coded.body).toMatchObject({ reasonCode: 'DEGRADED', reasonName: '변질', reason: '습기' });
    await adjust(workOrderId, scrap(lotId, 1, {})).expect(400);
    expect((await remaining(workOrderId, lotId)).scrappedQty).toBe(5);
  });
});
