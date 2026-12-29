/**
 * 재공 재고의 스위치 — 공장에 재공창고가 있으면 그 뒤 배포하는 마지막 공정 W/O 에 재공 위치가 적힌다(사용자 결정 2026-12-08
 * 「기본적으로 다 재공」). 공정 반제품 W/O 와 추적 시스템 연동 W/O 는 적지 않는다. 사용 중인 재공창고는 공장에 하나다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { InProcessPlace, ensureInProcessWarehouse } from './support/in-process-fixture';
import { WipLotFixture } from './support/wip-lot-fixture';
import { preIssueLots } from './support/pre-issued-lots';

describe('재공 재고 — 배포가 재공 위치를 적는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WipLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WipLotFixture(app, prisma, 'INPREL', ['W-06-07']);
    await fx.setup();
    // 같은 DB 로 다시 돌 때 앞 실행이 둔 재공창고를 끈다 — 첫 시험은 재공창고가 없는 공장에서 시작한다.
    await prisma.warehouse.updateMany({ where: { plant_id: fx.ids.plant, warehouse_type_code: 'IN_PROCESS' }, data: { is_active: false } });
  });

  afterAll(async () => {
    await app.close();
  });

  const locationOf = async (workOrderId: bigint) =>
    (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { in_process_location_id: true } })).in_process_location_id;
  const inProcessStock = (lotId: bigint, place: InProcessPlace) => prisma.inventory_balance.count({ where: { lot_id: lotId, location_id: place.locationId } });
  const setActive = (place: InProcessPlace, isActive: boolean) => prisma.warehouse.update({ where: { warehouse_id: place.warehouseId }, data: { is_active: isActive } });

  // 이 파일의 시험은 순서대로 돈다 — 재공창고가 없던 공장에 재공창고를 두고, 끄고, 다시 켠다.
  let place: InProcessPlace;

  it('재공창고가 없는 공장에서 배포한 W/O 는 재공 위치가 없고 실적이 재고를 만들지 않는다', async () => {
    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10, 10);

    await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);

    expect(await locationOf(workOrderId)).toBeNull();
    expect(await prisma.inventory_balance.count({ where: { lot_id: lots[0].lot_id } })).toBe(0);
  });

  it('재공창고를 둔 뒤 배포한 마지막 공정 W/O 는 재공 위치가 적히고 실적이 재공 재고가 된다 — 앞서 배포한 W/O 는 그대로다', async () => {
    const before = await fx.releasedWorkOrder('x_10', 10, 10);
    place = await ensureInProcessWarehouse(prisma, fx);
    await setActive(place, true);

    const { workOrderId, lots } = await fx.releasedWorkOrder('x_10', 10, 10);
    await fx.result(workOrderId, lots[0].lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);

    expect(await locationOf(workOrderId)).toBe(place.locationId);
    expect(await inProcessStock(lots[0].lot_id, place)).toBe(1);
    expect(await locationOf(before.workOrderId)).toBeNull();
  });

  it('공정 반제품(마지막이 아닌 공정) W/O 와 추적 시스템 연동 W/O 는 재공 위치를 적지 않는다', async () => {
    const wip = await fx.releasedWorkOrder('abc1_10', 10, 10);
    expect(await locationOf(wip.workOrderId)).toBeNull();

    // 연동이 사람 없이 세운 계획의 W/O — 실적 때 제품 입고를 따로 전기하므로 재공에 잡으면 재고가 두 번 선다.
    const planned = await fx.plannedWorkOrder('x_10', 10);
    const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: planned } });
    await prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: true } });
    try {
      await fx.release(planned, 10).expect(200);
      expect(await locationOf(planned)).toBeNull();
    } finally {
      await prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: false } });
    }
  });

  it('재공창고를 끄면 그 뒤 배포는 재공 위치를 적지 않는다', async () => {
    await setActive(place, false);
    try {
      const { workOrderId } = await fx.releasedWorkOrder('x_10', 10, 10);
      expect(await locationOf(workOrderId)).toBeNull();
    } finally {
      await setActive(place, true);
    }
  });

  it('반제품은 완제품 위치 없이 배포하고 실적이 재공에 쌓인다 — 완제품·연동 W/O·재공창고가 꺼진 공장은 지금처럼 막는다 (사용자 결정 2026-12-29)', async () => {
    const typeOfX = (type: string) => prisma.item.update({ where: { item_id: fx.ids.itemX }, data: { item_type_code: type } });
    const withoutLocation = async () => {
      const workOrderId = await fx.plannedWorkOrder('x_10', 10);
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { default_fg_location_id: null } });
      return workOrderId;
    };
    const missing = expect.objectContaining({ field: 'defaultFgLocationId', code: 'REQUIRED' });
    expect((await fx.release(await withoutLocation(), 10).expect(400)).body.errors).toEqual([missing]);

    await typeOfX('SEMI_FINISHED');
    try {
      const semi = await withoutLocation();
      await fx.release(semi, 10).expect(200);
      await preIssueLots(app, semi);
      await fx.backdateRelease(semi);
      const [lot] = await fx.slots(semi);
      await fx.result(semi, lot.lot_id, 10, '2026-11-25T03:00:00.000Z').expect(201);
      expect(await locationOf(semi)).toBe(place.locationId);
      expect(await inProcessStock(lot.lot_id, place)).toBe(1);

      const tracked = await withoutLocation();
      const { production_plan_id: planId } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: tracked } });
      const automatic = (on: boolean) => prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: on } });
      await automatic(true);
      try {
        expect((await fx.release(tracked, 10).expect(400)).body.errors).toEqual([missing]);
      } finally {
        await automatic(false);
      }

      const shownWarehouse = async (workOrderId: bigint) =>
        (await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200)).body.inProcessWarehouse;
      const waiting = await withoutLocation();
      expect(await shownWarehouse(waiting)).toMatchObject({ id: Number(place.warehouseId) });
      await setActive(place, false);
      expect((await fx.release(waiting, 10).expect(400)).body.errors).toEqual([missing]);
      // 배포한 W/O 는 배포가 적은 재공창고를 보인다 — 그 뒤 창고를 꺼도 그대로다.
      expect(await shownWarehouse(semi)).toMatchObject({ id: Number(place.warehouseId) });
      expect(await shownWarehouse(waiting)).toBeUndefined();
    } finally {
      await setActive(place, true);
      await typeOfX('FINISHED');
    }
  });

  it('사용 중인 재공창고가 있는 공장에는 재공창고를 하나 더 등록하거나 켤 수 없다', async () => {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: place.warehouseId } });
    const create = (code: string) => fx.http().post('/api/mdm/warehouses').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      plantId: Number(warehouse.plant_id), businessUnitId: Number(warehouse.business_unit_id), warehouseCode: code, warehouseName: `${code} 재공창고`,
      warehouseTypeCode: 'IN_PROCESS',
    });

    const second = await create(`${fx.prefix}-IPW2`).expect(400);
    expect(second.body.errors[0]).toMatchObject({ field: 'warehouseTypeCode', code: 'INVALID' });
    expect(second.body.errors[0].message).toContain(warehouse.warehouse_code);

    // 첫 창고를 끈 사이에 만든 둘째 창고가 쓰이는 동안에는 첫 창고를 다시 켜지 못한다.
    await setActive(place, false);
    const created = await create(`${fx.prefix}-IPW3-${randomUUID().slice(0, 4)}`).expect(201);
    try {
      const reactivated = await fx.http().post(`/api/mdm/warehouses/${place.warehouseId}:activate`).set('Cookie', fx.cookie)
        .set('Idempotency-Key', randomUUID()).set('If-Match', String(warehouse.version_no)).send();
      expect(reactivated.status).toBe(400);
      expect(reactivated.body.errors[0]).toMatchObject({ field: 'warehouseTypeCode', code: 'INVALID' });
    } finally {
      await prisma.warehouse.update({ where: { warehouse_id: BigInt(created.body.warehouseId) }, data: { is_active: false } });
      await setActive(place, true);
    }
  });
});
