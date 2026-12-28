import { Prisma } from '@prisma/client';
import { field, one } from '../../common/errors';
import { RELEASED_WORK_ORDER_STATUSES } from '../../core/work-order';

const LOCK = 'production.equipment-occupancy';

/** 어느 공장의 점유를 바꾸는가 — 하나를 고른다. */
export type OccupancyTarget = { productionOrderId: number | bigint } | { productionPlanId: number | bigint } | { workOrderId: number | bigint };

function plantSql(target: OccupancyTarget): Prisma.Sql {
  if ('productionOrderId' in target) {
    return Prisma.sql`SELECT plant_id FROM planning.production_order WHERE production_order_id = ${BigInt(target.productionOrderId)}`;
  }
  if ('productionPlanId' in target) {
    return Prisma.sql`SELECT o.plant_id FROM planning.production_plan p JOIN planning.production_order o USING (production_order_id)
      WHERE p.production_plan_id = ${BigInt(target.productionPlanId)}`;
  }
  return Prisma.sql`SELECT coalesce(o.plant_id, l.plant_id) AS plant_id FROM production.work_order w
    LEFT JOIN planning.production_plan p USING (production_plan_id) LEFT JOIN planning.production_order o USING (production_order_id)
    LEFT JOIN mdm.production_line l ON l.production_line_id = w.production_line_id WHERE w.work_order_id = ${BigInt(target.workOrderId)}`;
}

/** 단일/N 배정·여러 계획이 같은 설비를 서로 다른 순서로 잡아도 잠금 순환이 생기지 않게 한다. 공장마다 따로 잠근다.
 * 점유를 만드는 모든 경로가 행 잠금보다 먼저 호출하고, 같은 READ COMMITTED tx에서 재판정한다.
 * 공장 없는 옛 열쇠도 함께 쥔다(공유) — 배포가 바뀌는 동안 그 열쇠만 잡는 옛 서버와도 줄을 선다. 다음 릴리스에서 지운다. */
export async function lockEquipmentOccupancy(tx: Prisma.TransactionClient, target: OccupancyTarget): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${LOCK}))::text,
    pg_advisory_xact_lock(hashtextextended(${LOCK} || ':' || t.plant_id, 0))::text FROM (${plantSql(target)}) t`;
}

/** 다른 공장의 설비·금형을 배정한 W/O 도 막는다 — 겹침을 찾기 전에 그 자원의 공장도 잠근다. 자기 공장은 이미 쥐고 있어 기다리지 않는다. */
export async function lockResourcePlants(tx: Prisma.TransactionClient, resource: 'equipment' | 'mold', ids: bigint[]): Promise<void> {
  const plants = resource === 'equipment'
    ? Prisma.sql`SELECT DISTINCT plant_id FROM mdm.equipment WHERE equipment_id = ANY(${ids}::bigint[])`
    : Prisma.sql`SELECT DISTINCT plant_id FROM mdm.mold WHERE mold_id = ANY(${ids}::bigint[])`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK} || ':' || t.plant_id, 0))::text FROM (${plants} ORDER BY plant_id) t`;
}

/**
 * 같은 라인 안의 겹침은 막지 않는다(사용자 결정 2026-12-29) — 한 교대에 이어서 만드는 계획의 W/O 는 계획 시각이 모두 교대 전체다.
 * 라인이 빈 W/O 는 어느 라인에서 돌지 몰라 모두와 견준다.
 */
export function otherEquipmentLineWhere(lineId: bigint | null): Prisma.work_orderWhereInput {
  return lineId === null ? {} : { OR: [{ production_line_id: null }, { production_line_id: { not: lineId } }] };
}

export const sameLine = (lineId: bigint | null, otherLineId: bigint | null): boolean => lineId !== null && lineId === otherLineId;

const resourceSelect = { resource_type_code: true, equipment_id: true } as const;

export async function assertEquipmentOccupancy(tx: Prisma.TransactionClient, workOrderId: number | bigint, requireWindow = false): Promise<void> {
  const row = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: BigInt(workOrderId) },
    select: { work_order_id: true, status_code: true, production_line_id: true, planned_equipment_id: true, planned_start_at: true, planned_end_at: true,
      work_order_resource_assignment: { select: resourceSelect } },
  });
  if (RELEASED_WORK_ORDER_STATUSES.includes(row.status_code)) return;
  const ids = [...new Set([row.planned_equipment_id, ...row.work_order_resource_assignment
    .filter(resource => resource.resource_type_code === 'EQUIPMENT').map(resource => resource.equipment_id)]
    .filter((id): id is bigint => id !== null))];
  if (ids.length === 0) return;
  if (row.planned_start_at === null || row.planned_end_at === null) {
    if (!requireWindow) return;
    throw one(field('plannedStartAt', 'EQUIPMENT_WINDOW_REQUIRED', '설비를 배정하려면 계획 시작·종료를 지정하세요.'));
  }
  if (row.planned_start_at >= row.planned_end_at) throw one(field('plannedEndAt', 'EQUIPMENT_WINDOW_REQUIRED', '계획 종료를 시작 이후로 지정하세요.'));
  await lockResourcePlants(tx, 'equipment', ids);
  const rival = await tx.work_order.findFirst({
    where: { work_order_id: { not: row.work_order_id }, status_code: { notIn: RELEASED_WORK_ORDER_STATUSES },
      planned_start_at: { lt: row.planned_end_at }, planned_end_at: { gt: row.planned_start_at },
      AND: [otherEquipmentLineWhere(row.production_line_id)],
      OR: [{ planned_equipment_id: { in: ids } }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: { in: ids } } } }] },
    select: { work_order_no: true, planned_start_at: true, planned_end_at: true },
    orderBy: { work_order_id: 'asc' },
  });
  if (rival) throw one(field('plannedEquipmentId', 'EQUIPMENT_DOUBLE_BOOKED', `같은 시간에 배정된 작업지시(${rival.work_order_no})가 있습니다. 설비 배정 내역을 확인하세요.`));
}
