import { Prisma } from '@prisma/client';

import { InProcessWarehouse, inProcessWarehousesByPlant, isSemiInProcess } from '../../core/erp-warehouse/semi-in-process';
import type { WorkOrderRow } from './work-order-view';

/**
 * 반제품 W/O 의 생산품이 남는 재공창고 — W/O 번호별. 배포 전에는 공장의 사용 중인 재공창고, 배포 뒤에는 배포가 W/O 에 적은 위치의 창고다
 * (실적이 그 위치에 쌓인다 — 그 뒤 창고를 끄거나 바꿔도 그대로다). 반제품이 없는 쪽은 아무것도 묻지 않는다.
 */
export async function semiInProcessWarehouses(
  db: Pick<Prisma.TransactionClient, 'warehouse' | 'location'>, rows: readonly WorkOrderRow[],
): Promise<Map<bigint, InProcessWarehouse>> {
  const semi = rows.filter((row) => row.production_plan !== null
    && isSemiInProcess({ itemTypeCode: row.item.item_type_code, createdAutomatically: row.production_plan.created_automatically }));
  const plantOf = (row: WorkOrderRow) => (row.released_at === null ? row.production_plan?.production_order.plant_id : undefined);
  const locationIds = semi.flatMap((row) => (row.released_at === null || row.in_process_location_id === null ? [] : [row.in_process_location_id]));
  const [byPlant, locations] = await Promise.all([
    inProcessWarehousesByPlant(db, semi.flatMap((row) => plantOf(row) ?? [])),
    locationIds.length === 0 ? [] : db.location.findMany({
      where: { location_id: { in: locationIds } },
      select: { location_id: true, warehouse: { select: { warehouse_id: true, warehouse_code: true, warehouse_name: true } } },
    }),
  ]);
  const byLocation = new Map(locations.map(({ location_id, warehouse }) => [
    location_id, { id: Number(warehouse.warehouse_id), code: warehouse.warehouse_code, name: warehouse.warehouse_name },
  ]));
  return new Map(semi.flatMap((row) => {
    const plantId = plantOf(row);
    const warehouse = plantId === undefined ? byLocation.get(row.in_process_location_id ?? 0n) : byPlant.get(plantId);
    return warehouse === undefined ? [] : [[row.work_order_id, warehouse] as const];
  }));
}
