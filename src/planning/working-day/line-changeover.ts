import { Prisma } from '@prisma/client';

import { PLAN_CANCELLED_SQL } from '../production-plan/plan-quantity';
import { pairKey } from '../production-plan/resource-assign';

/** 계약 `PlanningWorkingDayChangeover` — 시간은 초. 연결이 없거나 칸이 비면 null. */
export interface Changeover {
  itemId: number;
  moldId: number | null;
  /** 기본 금형의 캐비티·사용 캐비티 — 화면이 자동 분배 기준 수량의 기본값으로 쓴다(사용자 2026-12-02). */
  cavityCount: number | null;
  activeCavityCount: number | null;
  moldChangeSeconds: number | null;
  purgeSeconds: number | null;
}

/** 계약 `PlanningWorkingDayLastPlan`. */
export interface LastPlan {
  planDate: string;
  shiftId: number | null;
  itemId: number;
  moldId: number | null;
}

interface LineMap {
  moldId: bigint | null;
  cavityCount: number | null;
  activeCavityCount: number | null;
  moldChangeMinutes: number | null;
  purgeMinutes: number | null;
}

const lineKey = (lineId: bigint, itemId: bigint): string => `${String(lineId)}:${String(itemId)}`;

/**
 * (라인 · 품목)마다 그 라인 설비에 걸린 사용 중 품목 연결 가운데 기본 → 우선순위 → id 순 첫 줄. 없으면 설비가 빈 연결에서 같은 순서로 고른다(사용자 2026-12-16).
 * 자동 분배가 앞 칸과 «기본 금형»이 같은지 본다 — W/O 에서 바꾼 금형은 보지 않는다(안내 값 · 사용자 2026-12-02).
 */
export async function lineMaps(
  client: Prisma.TransactionClient,
  pairs: readonly { plantId: bigint; lineId: bigint; itemIds: readonly bigint[] }[],
): Promise<(lineId: bigint, itemId: bigint) => LineMap | undefined> {
  const wanted = pairs.filter((pair) => pair.itemIds.length > 0);
  const rows = wanted.length === 0 ? [] : await client.item_resource_map.findMany({
    where: {
      is_active: true,
      OR: wanted.map((pair) => ({
        plant_id: pair.plantId,
        item_id: { in: [...pair.itemIds] },
        OR: [{ equipment: { production_line_id: pair.lineId } }, { equipment_id: null }],
      })),
    },
    select: {
      plant_id: true, item_id: true, mold_id: true, mold_change_minutes: true, purge_minutes: true,
      equipment: { select: { production_line_id: true } },
      mold: { select: { cavity_count: true, active_cavity_count: true } },
    },
    orderBy: [{ is_default: 'desc' }, { priority_no: 'asc' }, { item_resource_map_id: 'asc' }],
  });
  const byLine = new Map<string, LineMap>();
  const withoutEquipment = new Map<string, LineMap>();
  for (const row of rows) {
    const lineId = row.equipment?.production_line_id ?? null;
    const first = lineId === null ? withoutEquipment : byLine;
    const key = lineId === null ? pairKey(row.plant_id, row.item_id) : lineKey(lineId, row.item_id);
    if (first.has(key)) continue;
    first.set(key, {
      moldId: row.mold_id,
      cavityCount: row.mold?.cavity_count ?? null,
      activeCavityCount: row.mold === null ? null : (row.mold.active_cavity_count ?? row.mold.cavity_count),
      moldChangeMinutes: row.mold_change_minutes,
      purgeMinutes: row.purge_minutes,
    });
  }
  const plantOf = new Map(wanted.map((pair) => [pair.lineId, pair.plantId]));
  return (lineId, itemId) => {
    const plantId = plantOf.get(lineId);
    return byLine.get(lineKey(lineId, itemId)) ?? (plantId === undefined ? undefined : withoutEquipment.get(pairKey(plantId, itemId)));
  };
}

export function changeoverOf(itemId: bigint, map: LineMap | undefined): Changeover {
  return {
    itemId: Number(itemId),
    moldId: map?.moldId == null ? null : Number(map.moldId),
    cavityCount: map?.cavityCount ?? null,
    activeCavityCount: map?.activeCavityCount ?? null,
    moldChangeSeconds: map?.moldChangeMinutes == null ? null : map.moldChangeMinutes * 60,
    purgeSeconds: map?.purgeMinutes == null ? null : map.purgeMinutes * 60,
  };
}

interface LastPlanRow {
  idx: bigint;
  plan_date: string;
  planned_shift_id: bigint | null;
  item_id: bigint;
}

/**
 * 라인마다 `from` 직전의 살아 있는 마지막 계획 — 계획일 → 교대 시작 → 만드는 순서 → 계획 id 순으로 가장 늦은 것.
 * 살아 있는 계획은 순서 매기기(`plan-slot.ts`)와 같다: 작성중·확정에서 W/O 가 모두 취소된 확정 계획과 취소된 ERP W/O 의 계획을 뺀다.
 * 결과는 `targets` 순서의 배열이고 계획이 없으면 그 자리가 null 이다.
 */
export async function lastPlansBefore(
  client: Prisma.TransactionClient,
  targets: readonly { lineId: bigint; from: string }[],
): Promise<({ planDate: string; shiftId: bigint | null; itemId: bigint } | null)[]> {
  if (targets.length === 0) return [];
  // 날짜는 문자열을 date 로 읽는다 — 시각이 낀 값을 넘기면 시간대 변환이 끼어든다(CLAUDE.md).
  const rows = await client.$queryRaw<LastPlanRow[]>`
    SELECT t.idx, last.plan_date, last.planned_shift_id, last.item_id
      FROM unnest(${targets.map((target) => target.lineId)}::bigint[], ${targets.map((target) => target.from)}::date[])
           WITH ORDINALITY AS t(line_id, from_date, idx)
     CROSS JOIN LATERAL (
       SELECT p.plan_date::text AS plan_date, p.planned_shift_id, o.item_id
         FROM planning.production_plan p
         JOIN planning.production_order o ON o.production_order_id = p.production_order_id
         LEFT JOIN mdm.shift s ON s.shift_id = p.planned_shift_id
        WHERE p.planned_line_id = t.line_id AND p.plan_date < t.from_date
          AND o.status_code <> 'CANCELLED'
          AND NOT (p.status_code = 'CONFIRMED' AND ${PLAN_CANCELLED_SQL})
        ORDER BY p.plan_date DESC, s.start_time DESC NULLS LAST, p.line_sequence_no DESC NULLS LAST, p.production_plan_id DESC
        LIMIT 1) last`;
  const byIndex = new Map(rows.map((row) => [Number(row.idx) - 1, row]));
  return targets.map((_, index) => {
    const row = byIndex.get(index);
    return row === undefined ? null : { planDate: row.plan_date, shiftId: row.planned_shift_id, itemId: row.item_id };
  });
}
