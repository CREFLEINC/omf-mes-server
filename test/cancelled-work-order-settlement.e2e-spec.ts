/**
 * 취소된 W/O 의 자재 정산(사용자 결정 2026-12-20) — 자재가 나간 채 취소한 W/O 도 최종 마감한다. 상태는 취소 그대로이고,
 * 나간 자재를 모두 반납·이관·폐기해야 하며, 버린 양은 ERP 에 폐기(I96)로 · 다른 창고로 반납한 양은 재고이동(T01)으로 간다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { RowDraft } from '../src/integration/erp/outbound-rows';
import { finalConsumptionRows, finalReturnMoveRows } from '../src/integration/erp/send/work-order-consumption';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderAutoFinalizeRunner } from '../src/production/work-order/work-order-auto-finalize.runner';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { contractValidator } from './support/wip-lot-fixture';
import { FinalCloseFixture } from './support/final-close-fixture';

const PREFIX = 'CWS20';
const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number) => `2026-11-30T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('취소된 W/O 자재 정산 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let runner: WorkOrderAutoFinalizeRunner;
  let itemA: string;
  let hLocation: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX, ['W-02-06']);
    await fx.setup();
    runner = new WorkOrderAutoFinalizeRunner(true, prisma, { acquire: async () => true, release: async () => undefined }, app.get(WorkOrderFinalizeService));
    await prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data: { erp_order_no: `${PREFIX}-ERP-X` } });
    itemA = (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } })).item_code;
    const g = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: fx.ids.g } });
    const h = (await prisma.warehouse.findFirst({ where: { warehouse_code: `${PREFIX}-H` } })) ?? (await prisma.warehouse.create({ data: {
      plant_id: g.plant_id, business_unit_id: g.business_unit_id, warehouse_code: `${PREFIX}-H`, warehouse_name: `${PREFIX} 생산창고 H`,
      warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION',
    } }));
    hLocation = ((await prisma.location.findFirst({ where: { location_code: `${PREFIX}-H-S01` } })) ?? (await prisma.location.create({ data: {
      warehouse_id: h.warehouse_id, location_code: `${PREFIX}-H-S01`, location_name: `${PREFIX} 선반 H`, location_type_code: 'BIN',
    } }))).location_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string, body: object) => fx.http().post(path).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) => post(`/api/production/work-orders/${workOrderId}/close-adjustments`, body);
  const cancel = async (workOrderId: bigint) => {
    await fx.http().post(`/api/production/work-orders/${workOrderId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .set('If-Match', String(await fx.version(workOrderId))).send({ reasonCode: 'PLAN_CHANGE' }).expect(200);
  };
  /** 배포만 하고(작업 시작 전) 자재 A 를 `qty` 내보낸 뒤 취소한 W/O. */
  async function cancelledWithMaterial(qty: number) {
    const { workOrderId } = await fx.wip.releasedWorkOrder('x_10', 100, 100);
    const lot = await fx.issuedLot(workOrderId, qty, AT(0));
    await cancel(workOrderId);
    return { workOrderId, lot };
  }
  const list = async (query: Record<string, unknown>) => (await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
    .query({ size: 200, ...query }).expect(200)).body.items as { workOrderId: number; consumptionBlockCode?: string }[];
  const finalRow = (workOrderId: bigint) => prisma.work_order_final_close.findUnique({ where: { work_order_id: workOrderId } });
  const issues = async (workOrderId: bigint) =>
    (await finalConsumptionRows(prisma, workOrderId)).map(({ values: v }: RowDraft) => [v.SL_CD, v.ITEM_CD, v.ISSUE_QTY, v.ERP_MOV_TYPE, v.PRODT_ORDER_NO]);
  const moves = async (workOrderId: bigint) =>
    (await finalReturnMoveRows(prisma, workOrderId)).map(({ values: v }: RowDraft) => [v.FROM_SL_CD, v.TO_SL_CD, v.ITEM_CD, v.MOVE_QTY, v.ERP_MOV_TYPE]);

  it('50 을 내보내고 취소 → 20 폐기 · 30 을 다른 창고로 반납하면 정산된다 — 상태는 취소 그대로, ERP 는 I96 20 · T01 30', async () => {
    const { workOrderId, lot } = await cancelledWithMaterial(50);
    const blocked = await fx.finalize(workOrderId);
    expect([blocked.status, blocked.body.meta.reasons]).toEqual([409, [
      { code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: 50, judgement: 'SURPLUS' }] },
    ]]);

    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 20, reason: '오염' }).expect(201);
    await post('/api/production/material-returns', {
      businessDate: '2026-11-30', occurredAt: AT(4),
      lines: [{ lotId: Number(lot.lotId), returnQty: 30, destinationLocationId: Number(hLocation), confirmUndesignated: true }],
    }).expect(201);
    const preview = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect(preview.body).toMatchObject({ closed: false, reconcileTarget: true, blockers: [] });

    const settled = await fx.finalize(workOrderId);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ statusCode: 'CANCELLED', finalizeMethodCode: 'MANUAL', finalizedAt: expect.any(String), matchedRelationCount: 0 });
    expect(await issues(workOrderId)).toEqual([[`${PREFIX}-G`, itemA, '20', 'I96', null]]);
    expect(await moves(workOrderId)).toEqual([[`${PREFIX}-G`, `${PREFIX}-H`, itemA, '30', 'T01']]);
    expect((await fx.finalize(workOrderId)).body.code).toBe('ALREADY_FINALIZED');
  });

  it('이관받은 W/O 를 취소하면 이관받은 양을 정산한다 — 보낸 W/O 가 출고한 창고에서 버린 것으로 보낸다', async () => {
    const sender = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(sender.workOrderId, 130, AT(0));
    const { workOrderId } = await fx.wip.releasedWorkOrder('x_10', 100, 100);
    await adjust(sender.workOrderId, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty: 30, toWorkOrderId: Number(workOrderId) }).expect(201);
    await cancel(workOrderId);
    expect((await fx.finalize(workOrderId)).status).toBe(409);
    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 30, reason: '오염' }).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect(await issues(workOrderId)).toEqual([[`${PREFIX}-G`, itemA, '30', 'I96', null]]);
  });

  it('소모를 대조하지 않던 W/O(재작업 등)도 취소되면 남은 자재를 막고, 계획이 지워져 ERP W/O 를 잃었어도 폐기를 보낸다', async () => {
    const { workOrderId, lot } = await cancelledWithMaterial(10);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { consumption_reconcile: false, production_plan_id: null } });
    expect((await fx.finalize(workOrderId)).status).toBe(409);
    const { work_order_no: q } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    expect(await list({ q, consumptionMismatch: true })).toEqual([expect.objectContaining({ workOrderId: Number(workOrderId), consumptionBlockCode: 'CONSUMPTION_MISMATCH' })]);
    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 10, reason: '오염' }).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect(await issues(workOrderId)).toEqual([[`${PREFIX}-G`, itemA, '10', 'I96', null]]);
  });

  it('실적이 남은 채 취소된 옛 W/O — 실적으로 쓴 자재로 보지 않고 나간 양을 모두 정리해야 하며, 반제품 투입 부족으로는 막지 않는다', async () => {
    // 지금은 실적이 있으면 취소할 수 없다 — 그 전에 취소된 W/O 를 흉내 낸다.
    const { workOrderId, slots } = await fx.released('abc1_20', 100, 1);
    const lot = await fx.issuedLot(workOrderId, 10, AT(0));
    await fx.result(workOrderId, slots[0].lot_id, 10, AT(1)).expect(201);
    const used = await fx.released('x_10', 100, 1);
    await fx.issuedLot(used.workOrderId, 10, AT(0));
    await fx.result(used.workOrderId, used.slots[0].lot_id, 10, AT(1)).expect(201);
    await prisma.work_order.updateMany({ where: { work_order_id: { in: [workOrderId, used.workOrderId] } }, data: { status_code: 'CANCELLED' } });
    const reasons = [{ code: 'CONSUMPTION_MISMATCH', items: [{ itemId: Number(fx.itemA), diffQty: 10, judgement: 'SURPLUS' }] }];
    expect((await fx.finalize(workOrderId)).body.meta.reasons).toEqual(reasons);
    expect((await fx.finalize(used.workOrderId)).body.meta.reasons).toEqual(reasons);
    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 10, reason: '오염' }).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });

  it('자재가 나간 적 없는 취소 W/O 와 추적 시스템 연동 W/O 는 400 이다', async () => {
    const { workOrderId: empty } = await fx.wip.releasedWorkOrder('x_10', 100, 100);
    await cancel(empty);
    const tracking = await cancelledWithMaterial(10);
    const refused = async (workOrderId: bigint) => {
      const response = await fx.finalize(workOrderId);
      expect([response.status, response.body.errors]).toEqual([400, [{ scope: 'screen', code: 'STATE_LOCKED', message: '취소된 작업지시에 정산할 자재가 없습니다' }]]);
      expect(await finalRow(workOrderId)).toBeNull();
    };
    await refused(empty);
    await prisma.production_plan.update({ where: { production_plan_id: fx.wip.ids.planX }, data: { created_automatically: true } });
    try {
      await refused(tracking.workOrderId);
    } finally {
      await prisma.production_plan.update({ where: { production_plan_id: fx.wip.ids.planX }, data: { created_automatically: false } });
    }
  });

  it('「소모 불일치」 목록에 자재가 남은 취소 W/O 가 나오고, 다 정리했거나 자재가 없는 취소 W/O 는 나오지 않는다', async () => {
    const left = await cancelledWithMaterial(10);
    const cleared = await cancelledWithMaterial(10);
    await adjust(cleared.workOrderId, { kind: 'SCRAP', lotId: Number(cleared.lot.lotId), qty: 10, reason: '오염' }).expect(201);
    const { workOrderId: empty } = await fx.wip.releasedWorkOrder('x_10', 100, 100);
    await cancel(empty);
    const productionPlanId = Number(fx.wip.ids.planX);
    const blocked = new Map((await list({ productionPlanId, consumptionMismatch: true })).map((row) => [row.workOrderId, row.consumptionBlockCode]));
    expect(blocked.get(Number(left.workOrderId))).toBe('CONSUMPTION_MISMATCH');
    expect([blocked.has(Number(cleared.workOrderId)), blocked.has(Number(empty))]).toEqual([false, false]);
    const rest = (await list({ productionPlanId, consumptionMismatch: false, statusCode: 'CANCELLED' })).map((row) => row.workOrderId);
    expect(rest).toEqual(expect.arrayContaining([Number(cleared.workOrderId), Number(empty)]));
    expect(rest).not.toContain(Number(left.workOrderId));
  });

  it('자동 — 취소일 + 2 에는 안 하고 + 3 에 정산한다(미리보기 날짜와 같다) · 자재가 남은 취소 W/O 는 건너뛴다', async () => {
    const left = await cancelledWithMaterial(10);
    const cleared = await cancelledWithMaterial(10);
    await adjust(cleared.workOrderId, { kind: 'SCRAP', lotId: Number(cleared.lot.lotId), qty: 10, reason: '오염' }).expect(201);
    const { updated_at: cancelledAt } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: cleared.workOrderId } });
    const day = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(cancelledAt.getTime() + n * 86_400_000));
    const tick = (n: number) => runner.tick(new Date(`${day(n)}T05:00:00.000Z`), [fx.wip.ids.plant]);
    expect((await fx.preview(cleared.workOrderId).expect(200)).body.autoFinalizeOn).toBe(day(3));
    await tick(2);
    expect(await finalRow(cleared.workOrderId)).toBeNull();
    await tick(3);
    expect(await finalRow(cleared.workOrderId)).toMatchObject({ method_code: 'AUTO', finalized_by: null });
    expect(await finalRow(left.workOrderId)).toBeNull();
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: cleared.workOrderId } })).status_code).toBe('CANCELLED');
  });
});
