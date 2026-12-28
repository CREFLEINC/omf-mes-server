import { Prisma } from '@prisma/client';

import { IN_PROCESS_WAREHOUSE, plantInProcessWarehouses } from '../material-issue/production-warehouse';

/**
 * 반제품 W/O 의 생산품은 완제품 창고로 가지 않고 재공창고에 남는다(사용자 결정 2026-12-29) — 공장에 사용 중인 재공창고가 있으면
 * 완제품 위치를 채우지도 요구하지도 않는다. 사람이 직접 넣은 완제품 위치는 그대로 받는다.
 * 추적 시스템 연동이 세운 계획은 실적 때 완제품 위치로 바로 제품 입고하므로 언제나 완제품 위치가 있어야 한다.
 */
const SEMI_FINISHED = 'SEMI_FINISHED';

export interface InProcessTarget {
  plantId: bigint;
  itemTypeCode: string;
  createdAutomatically: boolean;
}

export async function staysInProcess(db: Pick<Prisma.TransactionClient, 'warehouse'>, target: InProcessTarget): Promise<boolean> {
  return isSemiInProcess(target) && (await plantInProcessWarehouses(db, target.plantId)).length > 0;
}

/** 공장의 재공창고를 보기 전 조건 — 여러 줄을 한 번에 보는 조회가 창고를 묶어 읽기 전에 거른다. */
export const isSemiInProcess = (target: Omit<InProcessTarget, 'plantId'>): boolean =>
  target.itemTypeCode === SEMI_FINISHED && !target.createdAutomatically;

/** 계약의 `inProcessWarehouse` — 반제품 생산품이 남는 재공창고. */
export interface InProcessWarehouse { id: number; code: string; name: string }

export async function inProcessWarehousesByPlant(
  db: Pick<Prisma.TransactionClient, 'warehouse'>, plantIds: readonly bigint[],
): Promise<Map<bigint, InProcessWarehouse>> {
  if (plantIds.length === 0) return new Map();
  const rows = await db.warehouse.findMany({
    where: { plant_id: { in: [...new Set(plantIds)] }, warehouse_type_code: IN_PROCESS_WAREHOUSE, is_active: true },
    select: { plant_id: true, warehouse_id: true, warehouse_code: true, warehouse_name: true },
  });
  return new Map(rows.map((row) => [row.plant_id, { id: Number(row.warehouse_id), code: row.warehouse_code, name: row.warehouse_name }]));
}

/** `staysInProcess` 와 같은 판정의 SQL — ⛔ 둘을 같이 고친다. 갈리면 ERP W/O 목록의 「배포 대기」와 실제 배포가 어긋난다. */
export const staysInProcessSql = (sql: { itemId: Prisma.Sql; plantId: Prisma.Sql; createdAutomatically: Prisma.Sql }): Prisma.Sql => Prisma.sql`(
  NOT ${sql.createdAutomatically}
  AND EXISTS (SELECT 1 FROM mdm.item si WHERE si.item_id = ${sql.itemId} AND si.item_type_code = ${SEMI_FINISHED})
  AND EXISTS (SELECT 1 FROM mdm.warehouse sw WHERE sw.plant_id = ${sql.plantId} AND sw.warehouse_type_code = ${IN_PROCESS_WAREHOUSE} AND sw.is_active))`;
