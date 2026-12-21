/**
 * 정상이 아닌 LOT 이관 막기(결함 16 · 사용자 결정 2026-12-21) — 불량·보류·검사 대기 LOT 은 다른 W/O 로 넘기지 않고 반납·폐기로 처리한다.
 * 품목 X(BOM 자재 A) W/O 끼리 같은 라인이라 이관 받는 쪽 판정은 모두 통과한다.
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
const BLOCKED = '불량·보류·검사 대기 중인 LOT 은 다른 W/O 로 이관할 수 없습니다. 반납하거나 폐기하세요.';
const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint };

describe('정상이 아닌 LOT 이관 막기 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'XFERBL');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const transfer = (from: bigint, to: bigint, lot: Lot, qty: number) =>
    adjust(from, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty, toWorkOrderId: Number(to) });
  const rows = async (workOrderId: bigint) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return response.body.items as { lotId: number; transferBlockedReason?: string; transferPlan?: { plannedQty: number } }[];
  };
  const rowOf = async (workOrderId: bigint, lot: Lot) => (await rows(workOrderId)).find((row) => row.lotId === Number(lot.lotId));
  const judge = (lot: Lot, status: string) => prisma.lot.update({ where: { lot_id: lot.lotId }, data: { status_code: status } });
  const hold = (lot: Lot) => prisma.lot_hold.create({ data: {
    lot_id: lot.lotId, reason_code: 'FOREIGN_MATTER_SUSPECTED', status_code: 'HELD', held_by: fx.wip.ids.userId, held_at: new Date(AT(1)),
  } });
  const transfers = (lot: Lot) => prisma.work_order_close_adjustment.count({ where: { lot_id: lot.lotId, kind_code: 'TRANSFER' } });
  /** 진행 중 X W/O 와 그 W/O 로 출고한 A-LOT. */
  async function openWorkOrder(issued: number) {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    return { workOrderId, lot: await fx.issuedLot(workOrderId, issued, AT(0)) };
  }

  it('불량 판정된 자재 LOT 은 이관이 400 이고 이관 기록과 받는 W/O 가 그대로다 — 현장 반납·폐기는 받는다', async () => {
    const a = await openWorkOrder(50);
    const b = await fx.released('x_10', 100, 2);
    await judge(a.lot, 'DEFECTIVE');

    const { body } = await transfer(a.workOrderId, b.workOrderId, a.lot, 20).expect(400);

    expect(body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'STATE_LOCKED', message: BLOCKED })]);
    expect(await transfers(a.lot)).toBe(0);
    expect(await rowOf(b.workOrderId, a.lot)).toBeUndefined();
    await adjust(a.workOrderId, { kind: 'FIELD_RETURN', lotId: Number(a.lot.lotId), qty: 10 }).expect(201);
    await adjust(a.workOrderId, { kind: 'SCRAP', lotId: Number(a.lot.lotId), qty: 5, reason: '불량' }).expect(201);
  });

  it('보류 중인 LOT 과 검사 대기 LOT 도 이관이 400 이다 — 보류를 풀면 이관된다', async () => {
    const held = await openWorkOrder(50);
    const pending = await openWorkOrder(50);
    const b = await fx.released('x_10', 100, 2);
    const holding = await hold(held.lot);
    await judge(pending.lot, 'INSPECTION_PENDING');

    for (const from of [held, pending]) {
      const { body } = await transfer(from.workOrderId, b.workOrderId, from.lot, 10).expect(400);
      expect(body.errors[0]).toMatchObject({ field: 'lotId', code: 'STATE_LOCKED', message: BLOCKED });
    }
    await prisma.lot_hold.update({ where: { lot_hold_id: holding.lot_hold_id }, data: {
      status_code: 'RELEASED', released_at: new Date(AT(2)), released_by: fx.wip.ids.userId, release_reason_code: 'INVESTIGATION_CLEARED',
    } });
    await transfer(held.workOrderId, b.workOrderId, held.lot, 10).expect(201);
  });

  it('남은 LOT 목록이 막힌 LOT 에 까닭을 싣고(보류가 판정보다 먼저), 이관 예정은 그 LOT 에 나누지 않고 정상 LOT 에 나눈다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const normal = await fx.issuedLot(workOrderId, 30, AT(0));
    const defective = await fx.issuedLot(workOrderId, 30, AT(2));
    const heldPending = await fx.issuedLot(workOrderId, 30, AT(3));
    await judge(defective, 'DEFECTIVE');
    await judge(heldPending, 'INSPECTION_PENDING');
    await hold(heldPending);
    const b = await fx.released('x_10', 100, 2);
    const request = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: b.workOrderId } });
    await prisma.work_order_transfer_plan.create({ data: {
      from_work_order_id: workOrderId, to_work_order_id: b.workOrderId, item_id: fx.wip.ids.itemA, uom_id: fx.uom, planned_qty: 20,
      material_issue_request_id: request.material_issue_request_id,
    } });

    const listed = await rows(workOrderId);
    const of = (lot: Lot) => listed.find((row) => row.lotId === Number(lot.lotId));

    expect(of(normal)).toMatchObject({ transferPlan: { plannedQty: 20 } });
    expect(of(normal)).not.toHaveProperty('transferBlockedReason');
    expect(of(defective)).toMatchObject({ transferBlockedReason: 'DEFECTIVE' });
    expect(of(defective)).not.toHaveProperty('transferPlan');
    expect(of(heldPending)).toMatchObject({ transferBlockedReason: 'HELD' });
    expect(of(heldPending)).not.toHaveProperty('transferPlan');
  });

  it('이관한 뒤 불량이 된 LOT 은 받은 W/O 가 다시 넘길 수 없고, 보낸 W/O 의 이관 취소는 된다', async () => {
    const a = await openWorkOrder(50);
    const b = await fx.released('x_10', 100, 2);
    const c = await fx.released('x_10', 100, 2);
    const created = await transfer(a.workOrderId, b.workOrderId, a.lot, 20).expect(201);
    await judge(a.lot, 'DEFECTIVE');

    expect(await rowOf(b.workOrderId, a.lot)).toMatchObject({ transferredInQty: 20, transferBlockedReason: 'DEFECTIVE' });
    await transfer(b.workOrderId, c.workOrderId, a.lot, 5).expect(400);
    await fx.http().post(`/api/production/work-orders/${a.workOrderId}/close-adjustments/${created.body.adjustmentId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
    expect(await rowOf(b.workOrderId, a.lot)).toBeUndefined();
  });
});
