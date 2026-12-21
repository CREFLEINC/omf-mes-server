import { Prisma } from '@prisma/client';

import { isAutoWorkOrderPlant } from '../../app/policy/plant-policy-text';
import { PrismaService } from '../../prisma/prisma.service';
import { localDate } from '../production-plan/plan-window';

export type AutoWorkOrderStateCode = 'RUNNING' | 'FAILED';
export interface AutoWorkOrderState {
  stateCode: AutoWorkOrderStateCode;
  errorText: string | null;
}

/**
 * OA 자동 W/O 실행기가 아직 할 일이 남은 ERP W/O(별칭 `o`) — 계획 없음 · 작성중 자동 계획 · 배포 전 W/O. 사람이 세운 계획이 하나라도
 * 있으면 실행기가 손대지 않는다. 실행기가 고르는 조건과 ERP W/O 목록의 「자동 배포 중」이 이 한 조각을 쓴다(사용자 결정 2026-12-22).
 * 공장 정책·재시도 간격은 부르는 쪽이 건다.
 */
export function autoWorkOrderPendingSql(): Prisma.Sql {
  return Prisma.sql`o.status_code <> 'CANCELLED'
         AND NOT o.is_mes_internal AND o.linked_internal_order_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM planning.production_plan p
                          WHERE p.production_order_id = o.production_order_id AND NOT p.created_automatically)
         AND (NOT EXISTS (SELECT 1 FROM planning.production_plan p WHERE p.production_order_id = o.production_order_id)
              OR EXISTS (SELECT 1 FROM planning.production_plan p
                          WHERE p.production_order_id = o.production_order_id AND p.status_code = 'DRAFT')
              OR EXISTS (SELECT 1 FROM production.work_order w
                           JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
                          WHERE p.production_order_id = o.production_order_id
                            AND w.released_at IS NULL AND w.status_code IN ('PLANNED', 'CONFIRMED')))`;
}

/**
 * 페이지 행의 자동 배포 상태 — 실패 기록이 있으면 FAILED(실행기가 10분 뒤 다시 한다), 없으면 RUNNING. 할 일이 없는 행은 맵에 없다.
 * 실행기가 꺼진 서버는 아무 행도 내지 않는다 — 끝나지 않는 로딩을 띄우지 않게.
 */
export async function autoWorkOrderStatesOf(
  db: PrismaService,
  rows: readonly { production_order_id: bigint; plant_id: bigint }[],
  enabled: boolean,
  now: Date = new Date(),
): Promise<Map<bigint, AutoWorkOrderState>> {
  const states = new Map<bigint, AutoWorkOrderState>();
  if (!enabled || rows.length === 0) return states;
  const plants = await db.plant.findMany({
    where: { plant_id: { in: [...new Set(rows.map((row) => row.plant_id))] } },
    select: { plant_id: true, timezone_code: true },
  });
  const autoPlants = new Set<bigint>();
  for (const plant of plants) {
    if (await isAutoWorkOrderPlant(db, plant.plant_id, localDate(now, plant.timezone_code))) autoPlants.add(plant.plant_id);
  }
  const ids = rows.filter((row) => autoPlants.has(row.plant_id)).map((row) => row.production_order_id);
  if (ids.length === 0) return states;
  const pending = await db.$queryRaw<{ id: bigint; error_text: string | null }[]>`
    SELECT o.production_order_id AS id, o.auto_work_order_error_text AS error_text
      FROM planning.production_order o
     WHERE o.production_order_id IN (${Prisma.join(ids)}) AND ${autoWorkOrderPendingSql()}`;
  for (const row of pending) {
    states.set(row.id, row.error_text === null ? { stateCode: 'RUNNING', errorText: null } : { stateCode: 'FAILED', errorText: row.error_text });
  }
  return states;
}
