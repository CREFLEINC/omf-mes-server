import { Prisma } from '@prisma/client';

import { plantUsesInTransit } from '../../app/policy/replenishment-in-transit';
import type { GoodsIssueHeaderWriteInput } from './issue-posting';

const MATERIAL_WAREHOUSE = 'MATERIAL';
const PRODUCTION_WAREHOUSE = 'PRODUCTION';

/**
 * 자재 창고 → 생산 창고 위치 출고이고 공장 정책이 켜져 있으면 이동 중으로 보낸다(사용자 결정 2026-12-20).
 * 받은 양은 생산창고 입고(수령)가 생산 창고 재고로 옮긴다.
 */
export async function isInTransitIssue(
  tx: Prisma.TransactionClient,
  header: Pick<GoodsIssueHeaderWriteInput, 'sourceWarehouseId' | 'destinationTypeCode' | 'destinationId'>,
  businessDate: string,
): Promise<boolean> {
  if (header.destinationTypeCode !== 'LOCATION' || header.destinationId === null) return false;
  const [source, destination] = await Promise.all([
    tx.warehouse.findUniqueOrThrow({
      where: { warehouse_id: header.sourceWarehouseId },
      select: { plant_id: true, warehouse_type_code: true },
    }),
    tx.location.findUniqueOrThrow({
      where: { location_id: header.destinationId },
      select: { warehouse: { select: { warehouse_type_code: true } } },
    }),
  ]);
  if (source.warehouse_type_code !== MATERIAL_WAREHOUSE) return false;
  if (destination.warehouse.warehouse_type_code !== PRODUCTION_WAREHOUSE) return false;
  return plantUsesInTransit(tx, source.plant_id, businessDate);
}
