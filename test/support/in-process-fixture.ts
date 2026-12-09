/**
 * 재공 재고 e2e 의 바탕 — `WipLotFixture` 공장의 재공창고와, 그 공장에서 배포한 X(공정 하나 · 생산 LOT) W/O.
 * 재공 위치는 배포가 적는다 — 재공창고가 있는 공장의 마지막 공정 W/O 다.
 */
import { PrismaService } from '../../src/prisma/prisma.service';
import { WipLotFixture } from './wip-lot-fixture';

export interface InProcessPlace {
  warehouseId: bigint;
  locationId: bigint;
}

export async function ensureInProcessWarehouse(prisma: PrismaService, fx: WipLotFixture): Promise<InProcessPlace> {
  const code = `${fx.prefix}-IPW`;
  const warehouse =
    (await prisma.warehouse.findFirst({ where: { warehouse_code: code } })) ??
    (await prisma.warehouse.create({ data: {
      plant_id: fx.ids.plant, business_unit_id: fx.ids.unit, warehouse_code: code, warehouse_name: `${fx.prefix} 재공창고`,
      warehouse_type_code: 'IN_PROCESS', management_level_code: 'WAREHOUSE',
    } }));
  // 창고마다 트리거가 「창고 전체」 위치를 만든다 — 나뉘지 않은 창고의 재고 자리다.
  const whole = await prisma.location.findFirstOrThrow({ where: { warehouse_id: warehouse.warehouse_id, system_role_code: 'WAREHOUSE_WHOLE' } });
  return { warehouseId: warehouse.warehouse_id, locationId: whole.location_id };
}

export async function inProcessWorkOrder(prisma: PrismaService, fx: WipLotFixture, place: InProcessPlace, orderQty: number, lotSize: number) {
  const released = await fx.releasedWorkOrder('x_10', orderQty, lotSize);
  const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: released.workOrderId }, select: { in_process_location_id: true } });
  if (row.in_process_location_id !== place.locationId) throw new Error(`배포가 재공 위치를 적지 않았다: W/O ${released.workOrderId}`);
  return released;
}
