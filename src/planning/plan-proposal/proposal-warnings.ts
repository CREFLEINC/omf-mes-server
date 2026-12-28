import { moldRivalWindows, rivalWindows } from '../../production/work-order/validation';
import { Prisma } from '@prisma/client';

import {
  RivalWindow,
  checkCalibration,
  checkDoubleBooked,
  checkMoldLife,
  moldMessage,
  moldOverlaps,
  localToday,
} from '../../production/work-order/validation';
import { ResolvedPlan } from './proposal-confirm-check';
import { OrderRow } from './proposal-reader';

/** 재검증 경고 하나 — field 는 본문 경로다. */
export interface RevalidationWarning {
  code: string;
  field: string;
  message: string;
}

interface Row {
  path: string;
  equipmentId: bigint | null;
  moldId: bigint | null;
  lineId: bigint | null;
  window: { planned_start_at: Date; planned_end_at: Date };
}

/** 금형 중복 — 재검증은 오류로, 확정은 번호를 뽑기 전에 409 로 낸다. 상대가 저장된 W/O 면 그 W/O 를, 이 본문의 다른 공정이면 그 칸(otherField)을 meta 에 싣는다. */
export interface MoldConflict {
  field: string;
  message: string;
  meta: Record<string, number | string>;
}

/**
 * 본문이 고른 4M·시각으로 4M 점검의 WARN(교정 기한·금형 수명)과 설비·금형 시간 중복을 다시 본다 — 판정은 4M 점검의 함수 그대로다.
 * 설비·금형 시간 중복은 저장된 다른 MES W/O 와 «이 본문의 다른 공정 W/O» 를 함께 본다. 확정은 WARN 을 다시 보지 않는다.
 */
export async function workOrderWarnings(
  client: Prisma.TransactionClient,
  order: OrderRow,
  resolved: readonly ResolvedPlan[],
  now: Date,
): Promise<{ warnings: RevalidationWarning[]; moldConflicts: MoldConflict[] }> {
  const rows: Row[] = resolved.flatMap((plan) => {
    return plan.body.workOrders.map((workOrder, at): Row => {
      const operationId = BigInt(workOrder.routingOperationId);
      const window = plan.windows.get(operationId);
      if (window === undefined) throw new Error(`판정이 공정 W/O 를 빠뜨렸다: ${operationId}`);
      return {
        path: `plans[${plan.index}].workOrders[${at}]`,
        equipmentId: idOf(workOrder.plannedEquipmentId),
        moldId: idOf(workOrder.plannedMoldId),
        lineId: plan.locations?.get(operationId)?.productionLineId ?? null,
        window: { planned_start_at: window.plannedStartAt, planned_end_at: window.plannedEndAt },
      };
    });
  });
  const today = localToday(now, order.plant.timezone_code);
  const equipmentIds = unique(rows.map((row) => row.equipmentId));
  const moldIds = unique(rows.map((row) => row.moldId));
  const [equipments, molds, rivals, moldRivals] = await Promise.all([
    equipmentIds.length === 0 ? [] : client.equipment.findMany({
      where: { equipment_id: { in: equipmentIds } },
      select: { equipment_id: true, status_code: true, is_active: true, calibration_required: true, calibration_due_date: true },
    }),
    moldIds.length === 0 ? [] : client.mold.findMany({
      where: { mold_id: { in: moldIds } },
      select: { mold_id: true, status_code: true, is_active: true, guaranteed_shot_count: true, current_shot_count: true },
    }),
    rivalWindows(client, 0, equipmentIds),
    moldRivalWindows(client, null, moldIds),
  ]);
  const equipmentFacts = new Map(equipments.map((row) => [row.equipment_id, row]));
  const moldFacts = new Map(molds.map((row) => [row.mold_id, row]));

  const warnings = rows.flatMap((row, index) => {
    const equipment = row.equipmentId === null ? [] : [row.equipmentId];
    const others: RivalWindow[] = rows
      .filter((other, at) => at !== index && other.equipmentId !== null)
      .map((other) => ({ planned_equipment_id: other.equipmentId, production_line_id: other.lineId, ...other.window }));
    const findings = [
      ...checkCalibration(equipment, equipmentFacts, today),
      ...checkMoldLife(row.moldId === null ? [] : [row.moldId], moldFacts),
      ...checkDoubleBooked(equipment, { ...row.window, production_line_id: row.lineId }, [...rivals, ...others]),
    ];
    return findings.map((finding) => ({ code: finding.code, field: `${row.path}.${finding.field}`, message: finding.message }));
  });
  const moldConflicts = rows.flatMap((row, index): MoldConflict[] => {
    const moldId = row.moldId;
    if (moldId === null) return [];
    const self = { ...row.window, production_line_id: row.lineId };
    const saved = moldRivals.find((rival) => moldOverlaps(self, rival, moldId));
    const sibling = saved === undefined
      ? rows.find((other, at) => at !== index && other.moldId !== null && moldOverlaps(self, { mold_id: other.moldId, production_line_id: other.lineId, ...other.window }, moldId))
      : undefined;
    const rival = saved ?? (sibling === undefined ? undefined : { production_line_id: sibling.lineId, ...sibling.window });
    if (rival === undefined) return [];
    return [{
      field: `${row.path}.plannedMoldId`,
      message: moldMessage(moldId),
      meta: {
        field: `${row.path}.plannedMoldId`,
        moldId: Number(moldId),
        ...(saved?.work_order_id === undefined ? {} : { workOrderId: Number(saved.work_order_id), workOrderNo: saved.work_order_no as string }),
        ...(sibling === undefined ? {} : { otherField: `${sibling.path}.plannedMoldId` }),
        ...(rival.production_line_id === null ? {} : { productionLineId: Number(rival.production_line_id) }),
        plannedStartAt: (rival.planned_start_at as Date).toISOString(),
        plannedEndAt: (rival.planned_end_at as Date).toISOString(),
      },
    }];
  });
  return { warnings, moldConflicts };
}

const idOf = (value: number | null | undefined): bigint | null => (value === undefined || value === null ? null : BigInt(value));

function unique(ids: readonly (bigint | null)[]): bigint[] {
  return [...new Set(ids.filter((id): id is bigint => id !== null))];
}
