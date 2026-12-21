/**
 * 반제품 후보의 재공 생산 LOT(사용자 결정 2026-12-12) — `GET …/wip-candidates` 의 `inProcessItems` 가 투입 등록이 출고 없이 받는 LOT 과
 * 같은 것을 낸다: 같은 공장 · 계획 BOM 자재 품목 · 정상 · 보류 없음 · 재공창고에 쓸 수 있는 양. 고객사 검증(12-11)에서 POP 작업자가
 * 재공 반제품을 찾지 못해 막힌 자리다. Q(공정 하나)는 투입 스캔을 쓰고 BOM 자재가 반제품 X 다(`in-process-flow` 와 같은 바탕).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (day: number, hour = 1) => `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Body = { inProcessItems: { lotId: number; remainingQty: number }[]; inProcessTruncated: boolean };

describe('반제품 후보 — 재공에서 바로 투입할 생산 LOT (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let itemX: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    // 후보는 공장의 재공 재고 전체를 보므로 실행마다 새 공장(접두어)을 쓴다 — 앞 실행의 재공 LOT 이 섞이지 않게.
    fx = new FinalCloseFixture(app, prisma, `IPC${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    itemX = fx.wip.ids.itemX;
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    await prisma.bom_component.updateMany({ where: { routing_operation_id: fx.ids.operationQ }, data: { component_item_id: itemX } });
  }, 120_000);

  // 시험마다 그 시험이 만든 재공 LOT 만 남긴다.
  beforeEach(async () => {
    await prisma.inventory_balance.updateMany({ where: { warehouse_id: inProcess.warehouseId }, data: { on_hand_qty: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 `qty` 가 잡힌 X 생산 LOT — 실적 시각 `at` 이 생산일이다. */
  async function semiProduct(qty: number, at = AT(20)): Promise<bigint> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, inProcess, qty, qty);
    await fx.wip.result(workOrderId, lots[0].lot_id, qty, at).expect(201);
    return lots[0].lot_id;
  }
  /** X 를 쓰는 Q W/O — 배포 뒤 진행 중. */
  async function consumer(): Promise<bigint> {
    const row = await prisma.work_order.create({ data: {
      work_order_no: `${fx.prefix}-${fx.run}-WOQ${fx.wip.next()}`, production_plan_id: fx.ids.planQ, routing_operation_id: fx.ids.operationQ,
      item_id: fx.ids.itemQ, order_qty: 10, uom_id: fx.uom, status_code: 'PLANNED', production_line_id: fx.wip.ids.line,
      default_wip_location_id: fx.wip.ids.location, default_fg_location_id: fx.wip.ids.location, default_scrap_location_id: fx.wip.ids.location,
    } });
    await fx.wip.release(row.work_order_id, 10).expect(200);
    await prisma.work_order.update({ where: { work_order_id: row.work_order_id }, data: { status_code: 'IN_PROGRESS' } });
    return row.work_order_id;
  }
  const candidates = (workOrderId: bigint, query: Record<string, string> = {}) =>
    fx.http().get(`/api/production/work-orders/${workOrderId}/wip-candidates`).query(query).set('Cookie', fx.cookie);
  const lotIds = (body: Body) => body.inProcessItems.map((item) => BigInt(item.lotId));

  it('재공창고에 있는 BOM 자재 생산 LOT 을 inProcessItems 에 담는다 — 생산일 내림차순 · sort·producedOn 은 items 와 같게', async () => {
    const older = await semiProduct(10, AT(20));
    const newer = await semiProduct(6, AT(21));
    const workOrderId = await consumer();

    const response = await candidates(workOrderId).expect(200);

    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/wip-candidates')(response.body)).toBe(true);
    expect(lotIds(response.body)).toEqual([newer, older]);
    expect(response.body.inProcessTruncated).toBe(false);
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: itemX } });
    expect(response.body.inProcessItems[1]).toMatchObject({
      itemId: Number(itemX), itemCode: item.item_code, itemName: item.item_name, producedOn: '2026-11-20', remainingQty: 10,
      workOrderNo: expect.any(String), uomCode: 'EA',
    });
    expect(lotIds((await candidates(workOrderId, { sort: 'asc' }).expect(200)).body)).toEqual([older, newer]);
    expect(lotIds((await candidates(workOrderId, { producedOn: '2026-11-21' }).expect(200)).body)).toEqual([newer]);
  });

  it('BOM 에 없는 품목 · 재공 0 · 보류 · 검사 대기 LOT 은 빠진다', async () => {
    const kept = await semiProduct(5);
    const spent = await semiProduct(5);
    await prisma.inventory_balance.updateMany({ where: { lot_id: spent }, data: { on_hand_qty: 0 } });
    const held = await semiProduct(5);
    await prisma.lot_hold.create({ data: {
      lot_id: held, reason_code: 'SUSPECT', status_code: 'HELD', target_lot_status_code: 'NORMAL', held_at: new Date(), held_by: fx.wip.ids.userId,
    } });
    const pending = await semiProduct(5);
    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'INSPECTION_PENDING' } });
    // Q 자신의 생산 LOT 이 재공에 있어도 Q 의 BOM 자재가 아니다.
    const own = await prisma.lot.create({ data: {
      lot_no: `${fx.prefix}-${fx.run}-OWN${fx.wip.next()}`, item_id: fx.ids.itemQ, lot_type_code: 'PRODUCTION', plant_id: fx.wip.ids.plant,
      initial_qty: 5, uom_id: fx.uom, source_type_code: 'WORK_ORDER', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.stock(own.lot_id, 5, inProcess.locationId);
    const workOrderId = await consumer();

    expect(lotIds((await candidates(workOrderId).expect(200)).body)).toEqual([kept]);
  });

  it('투입 스캔을 끈 공정과 추적 시스템 연동 W/O 는 inProcessItems 가 빈 배열이다', async () => {
    await semiProduct(5);
    const workOrderId = await consumer();
    expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toHaveLength(1);

    await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: false } });
    try {
      expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toEqual([]);
    } finally {
      await prisma.routing_operation.update({ where: { routing_operation_id: fx.ids.operationQ }, data: { material_input_managed: true } });
    }
    await prisma.production_plan.update({ where: { production_plan_id: fx.ids.planQ }, data: { created_automatically: true } });
    try {
      expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toEqual([]);
    } finally {
      await prisma.production_plan.update({ where: { production_plan_id: fx.ids.planQ }, data: { created_automatically: false } });
    }
  });

  it('다른 W/O 에 일부 투입한 LOT 은 재공에 남은 양만큼 보인다', async () => {
    const semi = await semiProduct(10);
    const first = await consumer();
    await fx.wip.consumeOnly(first, { lotId: semi, itemId: itemX }, 4, AT(22)).expect(201);
    const second = await consumer();

    expect((await candidates(second).expect(200)).body.inProcessItems).toEqual([expect.objectContaining({ lotId: Number(semi), remainingQty: 6 })]);
  });

  it('목록에서 고른 LOT 을 그대로 투입하면 201 이고, 다 쓰면 목록에서 빠진다', async () => {
    await semiProduct(8);
    const workOrderId = await consumer();
    const [picked] = (await candidates(workOrderId).expect(200)).body.inProcessItems;

    await fx.wip.consumeOnly(workOrderId, { lotId: BigInt(picked.lotId), itemId: BigInt(picked.itemId) }, picked.remainingQty, AT(22)).expect(201);

    expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toEqual([]);
  });

  it('⭐ 재공창고로 오는 중(이동 중)인 양은 목록에 안 보이고 투입하지 못한다 — 받은 양만 쓴다(A5d-3)', async () => {
    const semi = await semiProduct(10);
    await prisma.inventory_balance.updateMany({ where: { lot_id: semi }, data: { inventory_status_code: 'IN_TRANSIT' } });
    const workOrderId = await consumer();
    const lot = { lotId: semi, itemId: itemX };

    expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toEqual([]);
    const none = await fx.wip.consumeOnly(workOrderId, lot, 1, AT(22)).expect(400);
    expect(none.body.errors[0].message).toContain('재공에 남은 수량이 없습니다');

    // 4 만 받았다 — 오는 중 10 은 그대로 둔다.
    const [moving] = await prisma.inventory_balance.findMany({ where: { lot_id: semi } });
    const { inventory_balance_id: _, available_qty: __, created_at: ___, updated_at: ____, version_no: _____, ...dimension } = moving;
    await prisma.inventory_balance.create({ data: { ...dimension, inventory_status_code: 'AVAILABLE', on_hand_qty: 4 } });

    expect((await candidates(workOrderId).expect(200)).body.inProcessItems).toEqual([expect.objectContaining({ lotId: Number(semi), remainingQty: 4 })]);
    const over = await fx.wip.consumeOnly(workOrderId, lot, 5, AT(22)).expect(400);
    expect(over.body.errors[0].message).toContain('재공에 남은 수량(4)');
    await fx.wip.consumeOnly(workOrderId, lot, 4, AT(22)).expect(201);
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: semi }, orderBy: { inventory_balance_id: 'asc' } });
    expect(rows.map((row) => [row.inventory_status_code, row.on_hand_qty.toNumber()])).toEqual([['IN_TRANSIT', 10], ['AVAILABLE', 0]]);
  });
});
