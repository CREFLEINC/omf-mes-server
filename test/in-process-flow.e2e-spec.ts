/**
 * 재공 재고 — 처음 신고된 흐름이 끝까지 되는지 본다: 반제품(X)을 완성한 뒤 그것을 쓰는 품목(Q)의 계획·배포·투입·최종 마감이
 * 창고 입고·출고 없이 이어진다(사용자 결정 2026-12-08). 가용 수량과 배포의 자재 줄이 재공 재고를 센다.
 * Q(공정 하나)는 투입 스캔을 쓰고 BOM 자재가 X(개당 1)다. 이 공장은 생산 창고를 쓴다 — 배포가 출발 창고별 요청과 부족 목록을 낸다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { preIssueLots } from './support/pre-issued-lots';

const AT = (hour: number) => `2026-11-25T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('재공 재고 — 반제품 완성에서 완제품 최종 마감까지 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let itemX: bigint;
  let componentId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'INPFLW');
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
    componentId = (await prisma.bom_component.findFirstOrThrow({ where: { routing_operation_id: fx.ids.operationQ } })).bom_component_id;
  }, 120_000);

  // 가용·부족은 공장의 재공 재고 합을 본다 — 앞 시험이 재공에 남긴 X 를 비워 시험마다 그 시험이 만든 것만 남긴다.
  beforeEach(async () => {
    await prisma.inventory_balance.updateMany({ where: { item_id: itemX, warehouse_id: inProcess.warehouseId }, data: { on_hand_qty: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 `qty` 가 잡힌 X 생산 LOT — 배포가 재공 위치를 적고 실적이 재고를 잡는다. */
  async function semiProduct(qty: number): Promise<bigint> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, AT(0)).expect(201);
    return lots[0].lot_id;
  }
  /** Q W/O(지시 10)를 계획으로 세우고 배포한다 — 배포 응답(요청 요약·부족 목록)을 그대로 돌려준다. */
  async function releaseConsumer() {
    const row = await prisma.work_order.create({ data: {
      work_order_no: `${fx.prefix}-${fx.run}-WOQ${fx.wip.next()}`, production_plan_id: fx.ids.planQ, routing_operation_id: fx.ids.operationQ,
      item_id: fx.ids.itemQ, order_qty: 10, uom_id: fx.uom, status_code: 'PLANNED', production_line_id: fx.wip.ids.line,
      default_wip_location_id: fx.wip.ids.location, default_fg_location_id: fx.wip.ids.location, default_scrap_location_id: fx.wip.ids.location,
    } });
    const released = await fx.wip.release(row.work_order_id, 10).expect(200);
    await preIssueLots(app, row.work_order_id);
    await fx.wip.backdateRelease(row.work_order_id);
    return { workOrderId: row.work_order_id, body: released.body };
  }
  const requestedX = async (workOrderId: bigint): Promise<number> =>
    (await prisma.material_issue_request_line.findMany({ where: { item_id: itemX, material_issue_request: { work_order_id: workOrderId } } }))
      .reduce((sum, line) => sum + line.requested_qty.toNumber() + line.shortage_qty.toNumber(), 0);
  const availability = async () => (await fx.http().post('/api/planning/boms:material-availability').set('Cookie', fx.cookie)
    .send({ plantId: Number(fx.wip.ids.plant), lines: [{ bomComponentId: Number(componentId), quantity: 10 }] }).expect(200)).body.items[0];

  it('작업계획의 가용 수량이 재공에 있는 반제품을 센다', async () => {
    expect(await availability()).toMatchObject({ itemId: Number(itemX), requiredStockQty: 10, availableQty: 0, statusCode: 'SHORT' });

    await semiProduct(10);

    expect(await availability()).toMatchObject({ availableQty: 10, statusCode: 'ENOUGH' });
  });

  it('반제품·제품 자재는 재공에 있든 없든 생산 창고 출고요청에 담지 않는다 — 재공에서 투입 스캔으로 받는다(사용자 결정 2026-12-09)', async () => {
    const none = await releaseConsumer();
    // 재공에도 제품창고에도 없다 — 앞 공정 실적을 기다린다.
    expect(none.body.materialReadiness.semiFinishedPending).toEqual([expect.objectContaining({ itemId: Number(itemX), qty: 10 })]);
    expect(await requestedX(none.workOrderId)).toBe(0);

    await semiProduct(4);
    const part = await releaseConsumer();
    expect(await requestedX(part.workOrderId)).toBe(0);
    expect(part.body.materialReadiness.semiFinishedPending).toEqual([expect.objectContaining({ itemId: Number(itemX), qty: 6 })]);
  });

  it('반제품을 완성하고 그 품목을 쓰는 W/O 를 배포하면, 입고·출고 없이 투입 스캔과 최종 마감까지 된다', async () => {
    const semi = await semiProduct(10);
    const { workOrderId, body } = await releaseConsumer();
    expect(body.materialReadiness.semiFinishedPending).toEqual([]);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'IN_PROGRESS' } });
    const [product] = await fx.wip.slots(workOrderId);

    await fx.wip.consumeOnly(workOrderId, { lotId: semi, itemId: itemX }, 10, AT(1)).expect(201);
    await fx.result(workOrderId, product.lot_id, 10, AT(2)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect((await fx.matches(workOrderId)).map(([target, source, qty]) => [target, source, qty])).toEqual([[product.lot_id, semi, 10]]);
    // 반제품은 재공에서 다 나갔고, 창고 입고 전표와 출고 전표는 하나도 서지 않았다. 만든 Q 는 재공에 재고로 잡혔다.
    expect((await prisma.inventory_balance.findMany({ where: { lot_id: semi } })).reduce((sum, row) => sum + row.on_hand_qty.toNumber(), 0)).toBe(0);
    expect(await prisma.goods_receipt_line.count({ where: { lot_id: semi } })).toBe(0);
    expect(await prisma.goods_issue_line.count({ where: { lot_id: semi } })).toBe(0);
    const made = await prisma.inventory_balance.findMany({ where: { lot_id: product.lot_id } });
    expect(made.map((row) => [row.location_id, row.on_hand_qty.toNumber()])).toEqual([[inProcess.locationId, 10]]);
  });
});
