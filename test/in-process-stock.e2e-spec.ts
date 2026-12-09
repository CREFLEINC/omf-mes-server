/**
 * 재공 재고 — 재공 위치가 있는 W/O 의 실적이 재공창고에 생산 LOT 재고를 잡는다(사용자 결정 2026-12-08).
 * 바탕은 `support/wip-lot-fixture.ts` 의 공정 하나 품목 X(생산 LOT). 재공 위치는 배포가 채우기 전이라 여기서 직접 적는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { plantProductionWarehouses } from '../src/core/material-issue/production-warehouse';
import { PICKABLE_BALANCE, allocateStock } from '../src/core/picking/picking-generation';
import { PrismaService } from '../src/prisma/prisma.service';
import { WipLotFixture } from './support/wip-lot-fixture';

describe('재공 재고 — 실적이 재공창고에 생산 LOT 재고를 잡는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;
  let inProcess: { warehouseId: bigint; locationId: bigint };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'INPROC');
    await fx.setup();
    const code = `${fx.prefix}-IPW`;
    const warehouse =
      (await prisma.warehouse.findFirst({ where: { warehouse_code: code } })) ??
      (await prisma.warehouse.create({ data: {
        plant_id: fx.ids.plant, business_unit_id: fx.ids.unit, warehouse_code: code, warehouse_name: `${fx.prefix} 재공창고`,
        warehouse_type_code: 'IN_PROCESS', management_level_code: 'WAREHOUSE',
      } }));
    // 창고마다 트리거가 「창고 전체」 위치를 만든다 — 나뉘지 않은 창고의 재고 자리다.
    const whole = await prisma.location.findFirstOrThrow({ where: { warehouse_id: warehouse.warehouse_id, system_role_code: 'WAREHOUSE_WHOLE' } });
    inProcess = { warehouseId: warehouse.warehouse_id, locationId: whole.location_id };
  });

  afterAll(async () => {
    await app.close();
  });

  /** 배포한 X 의 W/O 에 재공 위치를 적는다 — 스위치(배포가 채움)가 들어오기 전의 대역이다. */
  async function inProcessWorkOrder(orderQty: number, lotSize: number) {
    const released = await fx.releasedWorkOrder('x_10', orderQty, lotSize);
    await prisma.work_order.update({ where: { work_order_id: released.workOrderId }, data: { in_process_location_id: inProcess.locationId } });
    return released;
  }

  function post(body: Record<string, unknown>) {
    return fx.http()
      .post('/api/production/production-results')
      .set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID())
      .set('X-Worker-No', fx.workerNo)
      .send({ uomId: Number(fx.ids.uom), resultSourceCode: 'MANUAL', ...body });
  }

  const balancesOf = (lotId: bigint) => prisma.inventory_balance.findMany({ where: { lot_id: lotId } });
  const ledgerOf = (productionResultId: number) =>
    prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'PRODUCTION_RESULT', source_document_id: BigInt(productionResultId) },
      include: { inventory_transaction_line: true },
    });

  it('재공 위치가 있는 W/O 의 실적은 재공에 LOT 별 재고를 배분 수량만큼 만든다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(30, 20);

    const response = await post({
      workOrderId: Number(workOrderId), occurredAt: '2026-11-25T03:00:00.000Z', goodQty: 30,
      lotAllocations: [{ lotId: Number(lots[0].lot_id), allocatedQty: 20 }, { lotId: Number(lots[1].lot_id), allocatedQty: 10 }],
    }).expect(201);

    for (const [lot, qty] of [[lots[0], 20], [lots[1], 10]] as const) {
      const balances = await balancesOf(lot.lot_id);
      expect(balances).toHaveLength(1);
      expect(balances[0]).toMatchObject({
        warehouse_id: inProcess.warehouseId, location_id: inProcess.locationId, item_id: fx.ids.itemX,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE',
      });
      expect(balances[0].on_hand_qty.toNumber()).toBe(qty);
    }
    // 원장은 그 실적을 가리킨다 — 번호도 실적 번호 그대로라 두 표를 맞대 볼 수 있다. 입고 전표는 만들지 않는다.
    const ledger = await ledgerOf(response.body.productionResultId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ transaction_type_code: 'PRODUCTION_OUTPUT', transaction_no: response.body.productionResultNo });
    expect(ledger[0].inventory_transaction_line).toHaveLength(2);
    expect(await prisma.goods_receipt_line.count({ where: { lot_id: { in: lots.map((lot) => lot.lot_id) } } })).toBe(0);
  });

  it('같은 LOT 에 실적을 두 번 올리면 재공 재고가 합쳐지고 거래는 실적마다 하나다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(30, 30);

    const first = await fx.result(workOrderId, lots[0].lot_id, 12, '2026-11-25T03:00:00.000Z').expect(201);
    const second = await fx.result(workOrderId, lots[0].lot_id, 8, '2026-11-25T04:00:00.000Z').expect(201);

    const balances = await balancesOf(lots[0].lot_id);
    expect(balances).toHaveLength(1);
    expect(balances[0].on_hand_qty.toNumber()).toBe(20);
    expect(await ledgerOf(first.body.productionResultId)).toHaveLength(1);
    expect(await ledgerOf(second.body.productionResultId)).toHaveLength(1);
  });

  it('재공 위치가 없는 W/O 는 재고를 만들지 않는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10, 10);

    const response = await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);

    expect(await balancesOf(lots[0].lot_id)).toEqual([]);
    expect(await ledgerOf(response.body.productionResultId)).toEqual([]);
  });

  it('검사가 열린 W/O 는 검사 대기 품질로 재공에 잡히고 집을 수 있는 재고가 아니다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    await prisma.inspection_request.create({ data: {
      inspection_request_no: `${fx.prefix}-${fx.run}-PQC${fx.next()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER',
      target_id: workOrderId, work_order_id: workOrderId, item_id: fx.ids.itemX, target_qty: 10, uom_id: fx.ids.uom,
      status_code: 'REQUESTED', requested_at: new Date('2026-11-25T02:00:00.000Z'),
    } });

    await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);

    const balances = await balancesOf(lots[0].lot_id);
    expect(balances).toHaveLength(1);
    expect(balances[0].quality_status_code).toBe('INSPECTION_PENDING');
    expect(balances[0].on_hand_qty.toNumber()).toBe(10);
    expect(await prisma.inventory_balance.count({ where: { ...PICKABLE_BALANCE, lot_id: lots[0].lot_id } })).toBe(0);
  });

  it('LOT 배분이 없는 실적(불량만)은 재고를 만들지 않는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);

    const response = await post({ workOrderId: Number(workOrderId), occurredAt: '2026-11-25T03:00:00.000Z', defectQty: 4 }).expect(201);

    expect(await balancesOf(lots[0].lot_id)).toEqual([]);
    expect(await ledgerOf(response.body.productionResultId)).toEqual([]);
  });

  it('영업일을 보내면 그 날짜로, 안 보내면 실적 시각의 공장 현지 날짜로 전기한다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(20, 20);
    const allocation = (qty: number) => ({ goodQty: qty, lotAllocations: [{ lotId: Number(lots[0].lot_id), allocatedQty: qty }] });

    // 18:30Z 는 하노이(+7) 다음 날 01:30 이다 — UTC 날짜(11-25)도 서버의 오늘도 아니다.
    const derived = await post({ workOrderId: Number(workOrderId), occurredAt: '2026-11-25T18:30:00.000Z', ...allocation(5) }).expect(201);
    const sent = await post({
      workOrderId: Number(workOrderId), occurredAt: '2026-11-25T18:40:00.000Z', businessDate: '2026-11-25', ...allocation(5),
    }).expect(201);

    const dateOf = async (id: number) => (await ledgerOf(id))[0].business_date.toISOString().slice(0, 10);
    expect(await dateOf(derived.body.productionResultId)).toBe('2026-11-26');
    expect(await dateOf(sent.body.productionResultId)).toBe('2026-11-25');
  });

  it('실적 단위가 생산 LOT 단위와 다르면 400 이고 실적도 저장되지 않는다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.ids.uom } } });

    const response = await post({
      workOrderId: Number(workOrderId), occurredAt: '2026-11-25T03:00:00.000Z', uomId: Number(other.uom_id), goodQty: 10,
      lotAllocations: [{ lotId: Number(lots[0].lot_id), allocatedQty: 10 }],
    }).expect(400);

    expect(response.body.errors[0]).toMatchObject({ field: 'uomId', code: 'INVALID' });
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(0);
    expect(await balancesOf(lots[0].lot_id)).toEqual([]);
  });

  it('재공 재고는 피킹이 집지 않고 재공창고는 출고 요청의 출발 창고가 아니다', async () => {
    const { workOrderId, lots } = await inProcessWorkOrder(10, 10);
    await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);
    expect(await prisma.inventory_balance.count({ where: { ...PICKABLE_BALANCE, lot_id: lots[0].lot_id } })).toBe(1);

    const allocation = await allocateStock(prisma, {
      plantId: fx.ids.plant, demands: [{ lineNo: 1, itemId: fx.ids.itemX, uomId: fx.ids.uom, qty: new Prisma.Decimal(10) }],
    });

    expect(allocation.orders).toEqual([]);
    expect(await plantProductionWarehouses(prisma, fx.ids.plant)).not.toContain(inProcess.warehouseId);
  });
});
