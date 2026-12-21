import { PrismaClient } from '@prisma/client';

/**
 * 이동 중 늘 켜짐(사용자 결정 2026-12-21) 전에 확정한 자재 창고 → 생산 창고 출고를 만든다 — 서버는 이제 그 모양을 만들지 않지만
 * 그때 확정한 출고(헤더 `in_transit` 끔 · 원장 · 잔액이 바로 생산 창고 가용 · 출고 때 ERP 송신)는 남아 있다.
 * 출고하는 동안만 보낸 창고를 자재 창고가 아닌 것으로 두면 서버가 옛 경로 그대로 전기한다. 끝나면 되돌린다.
 */
export async function beforeAlwaysOn<T>(prisma: PrismaClient, sourceWarehouseId: bigint, ship: () => Promise<T>): Promise<T> {
  await prisma.warehouse.update({ where: { warehouse_id: sourceWarehouseId }, data: { warehouse_type_code: 'GENERAL' } });
  try {
    return await ship();
  } finally {
    await prisma.warehouse.update({ where: { warehouse_id: sourceWarehouseId }, data: { warehouse_type_code: 'MATERIAL' } });
  }
}
