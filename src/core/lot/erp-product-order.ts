import type { Prisma } from '@prisma/client';

import { productionRootOf } from './production-root';

/** 만든 제품이 ERP 에 들어가는 자리 — ERP 는 생산입고를 ERP W/O 의 창고(SL_CD)에 넣는다. */
export interface ErpProductOrder {
  workOrderId: bigint;
  workOrderNo: string;
  erpOrderNo: string;
  plantId: bigint;
  plantCode: string;
  warehouseCode: string | null;
}

/**
 * LOT 을 만든 W/O 의 ERP W/O. ERP 번호 없는 오더의 LOT 은 맵에 없다. 나눈 LOT 은 원래 LOT 의 W/O 로 본다.
 * 생산입고가 실제로 나가는지(앞 공정 · 양품 없음)는 보지 않는다 — 그 송신이 정한다.
 */
export async function erpProductOrders(
  db: Pick<Prisma.TransactionClient, '$queryRaw' | 'work_order'>, lotIds: readonly bigint[],
): Promise<Map<bigint, ErpProductOrder>> {
  const roots = await productionRootOf(db, lotIds);
  const workOrderIds = [...roots.values()].flatMap((root) => (root === null ? [] : [root.workOrderId]));
  if (workOrderIds.length === 0) return new Map();
  const workOrders = await db.work_order.findMany({
    where: {
      work_order_id: { in: workOrderIds },
      production_plan: { production_order: { erp_order_no: { not: null } } },
    },
    select: {
      work_order_id: true, work_order_no: true,
      production_plan: { select: { production_order: { select: {
        erp_order_no: true, erp_storage_location_code: true, plant: { select: { plant_id: true, plant_code: true } },
      } } } },
    },
  });
  const orders = new Map<bigint, ErpProductOrder>();
  for (const row of workOrders) {
    const order = row.production_plan?.production_order;
    if (order === undefined || order.erp_order_no === null) continue;
    orders.set(row.work_order_id, {
      workOrderId: row.work_order_id, workOrderNo: row.work_order_no, erpOrderNo: order.erp_order_no,
      plantId: order.plant.plant_id, plantCode: order.plant.plant_code, warehouseCode: order.erp_storage_location_code,
    });
  }
  return new Map([...roots].flatMap(([lotId, root]) => {
    const order = root === null ? undefined : orders.get(root.workOrderId);
    return order === undefined ? [] : [[lotId, order] as const];
  }));
}
