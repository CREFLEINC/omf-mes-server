import { Prisma } from '@prisma/client';

import type { GoodsIssueHeaderWriteInput } from './issue-posting';

const MATERIAL_WAREHOUSE = 'MATERIAL';
const PRODUCTION_WAREHOUSE = 'PRODUCTION';

/**
 * 자재 창고 → 생산 창고 위치 출고는 모든 공장에서 늘 이동 중으로 보낸다(사용자 결정 2026-12-20 · 늘 켜짐 2026-12-21).
 * 받은 양은 생산창고 입고(수령)가 생산 창고 재고로 옮긴다.
 */
export async function isInTransitIssue(
  tx: Prisma.TransactionClient,
  header: Pick<GoodsIssueHeaderWriteInput, 'sourceWarehouseId' | 'destinationTypeCode' | 'destinationId'>,
): Promise<boolean> {
  if (header.destinationTypeCode !== 'LOCATION' || header.destinationId === null) return false;
  const [source, destination] = await Promise.all([
    tx.warehouse.findUniqueOrThrow({
      where: { warehouse_id: header.sourceWarehouseId },
      select: { warehouse_type_code: true },
    }),
    tx.location.findUniqueOrThrow({
      where: { location_id: header.destinationId },
      select: { warehouse: { select: { warehouse_type_code: true } } },
    }),
  ]);
  if (source.warehouse_type_code !== MATERIAL_WAREHOUSE) return false;
  return destination.warehouse.warehouse_type_code === PRODUCTION_WAREHOUSE;
}
