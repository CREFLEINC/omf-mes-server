import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { resolveWorkingDays } from '../../app/policy/working-day-resolver';
import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { PlanningCalendarDay, daysBetween } from '../../core/calendar/working-day';

import { shiftsForProcessTypes } from '../../mdm/shift/shift-process-type';
import { dayStartOf, timeOfColumn } from '../production-plan/plan-window';
import { pairKey } from '../production-plan/resource-assign';
import { cycleTimeCapacity } from '../production-plan/standard-cycle-time';
import { Changeover, LastPlan, changeoverOf, lastPlansBefore, lineMaps, moldItems } from './line-changeover';
import { CapacityShift, dayAvailableSeconds, shiftAvailableSeconds } from './shift-capacity';

/** 묶음 하나의 기간 상한(양 끝 포함) — 계약과 같은 값. 묶음 수 상한은 계약 maxItems 가 막는다. */
const MAX_DAYS = 92;

export interface WorkingDayResolveBody {
  targets: {
    plantId: number;
    productionLineId?: number | null;
    /** 최대 수량을 셀 교대를 이 공정의 유형으로 좁힌다(사용자 결정 2026-12-16). 생략·null 이면 공장 교대 전부. */
    processId?: number | null;
    from: string;
    to: string;
    capacity?: { cycleTimeSec: number; decimalScale: number; cycleQty?: number };
    itemIds?: number[];
  }[];
}

interface ShiftCapacity {
  shiftId: number;
  availableSeconds: number;
  capacityQty: number;
}

type ResolvedDay = PlanningCalendarDay & { capacityQty?: number; shifts?: ShiftCapacity[] };

export interface WorkingDayResolveResult {
  items: {
    plantId: number;
    productionLineId: number | null;
    from: string;
    to: string;
    days: ResolvedDay[];
    expectedStopPct?: number;
    changeovers?: Changeover[];
    lastPlanBefore?: LastPlan | null;
  }[];
}

type Target = WorkingDayResolveBody['targets'][number];
type PlantShift = CapacityShift & { shiftId: bigint; process_type_code: string | null };

/** 없는 공장·기간·라인·품목은 400, 그다음 데이터 범위 밖 공장은 403 — 공장을 고르는 다른 조회(`plantScopeFor`)와 같은 모양이다. */
export async function resolveTargets(
  client: Prisma.TransactionClient,
  body: WorkingDayResolveBody,
  scope: bigint[] | null,
): Promise<WorkingDayResolveResult> {
  const plantIds = [...new Set(body.targets.map((target) => BigInt(target.plantId)))];
  const lineIds = [...new Set(body.targets.flatMap((target) => (target.productionLineId == null ? [] : [BigInt(target.productionLineId)])))];
  const itemIds = [...new Set(body.targets.flatMap((target) => (target.itemIds ?? []).map(BigInt)))];
  const processIds = [...new Set(body.targets.flatMap((target) => (target.processId == null ? [] : [BigInt(target.processId)])))];
  const [plants, lines, items, processes] = await Promise.all([
    client.plant.findMany({ where: { plant_id: { in: plantIds } }, select: { plant_id: true, timezone_code: true } }),
    lineIds.length === 0 ? [] : client.production_line.findMany({ where: { production_line_id: { in: lineIds } }, select: { production_line_id: true, plant_id: true, expected_stop_pct: true } }),
    itemIds.length === 0 ? [] : client.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true } }),
    processIds.length === 0 ? [] : client.process.findMany({ where: { process_id: { in: processIds } }, select: { process_id: true, plant_id: true, process_type_code: true } }),
  ]);
  const timezones = new Map(plants.map((plant) => [plant.plant_id, plant.timezone_code]));
  const plantOfLine = new Map(lines.map((line) => [line.production_line_id, line.plant_id]));
  const stopPctOf = new Map(lines.map((line) => [line.production_line_id, line.expected_stop_pct?.toNumber() ?? 0]));
  const knownItems = new Set(items.map((item) => item.item_id));
  const processOf = new Map(processes.map((process) => [process.process_id, process]));

  const errors = body.targets.flatMap((target, index) => targetErrors(target, `targets[${index}]`, timezones, plantOfLine, knownItems, processOf));
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  const denied: ErrorItem[] = body.targets.flatMap((target, index) => (scope === null || scope.includes(BigInt(target.plantId))
    ? []
    : [{ scope: 'field' as const, field: `targets[${index}].plantId`, code: ERROR_CODE.PERMISSION_DENIED, message: '이 공장에 대한 데이터 권한이 없습니다.' }]));
  if (denied.length > 0) throw new ContractException(HttpStatus.FORBIDDEN, denied);

  // 기간 직전 계획과 전환 시간은 최대 수량을 물은 라인 묶음만 본다 — 자동 분배가 그 칸의 가동 시간에서 뺀다.
  const lineTargets = body.targets.map((target) => (target.capacity !== undefined && target.productionLineId != null
    ? { plantId: BigInt(target.plantId), lineId: BigInt(target.productionLineId), from: target.from, itemIds: (target.itemIds ?? []).map(BigInt) }
    : null));
  const asked = lineTargets.flatMap((target) => (target === null ? [] : [target]));
  const [shiftsByPlant, days, lastPlanList] = await Promise.all([
    capacityShifts(client, body.targets),
    resolveWorkingDays(client, body.targets.map((target) => ({
      plantId: BigInt(target.plantId),
      lineId: target.productionLineId == null ? null : BigInt(target.productionLineId),
      from: target.from,
      to: target.to,
    }))),
    lastPlansBefore(client, asked),
  ]);
  const lastPlans = new Map(asked.map((target, index) => [target, lastPlanList[index]]));
  const [mapOf, moldItemKeys] = await Promise.all([
    lineMaps(client, asked.map((target) => {
      const last = lastPlans.get(target);
      return { plantId: target.plantId, lineId: target.lineId, itemIds: last == null ? target.itemIds : [...target.itemIds, last.itemId] };
    })),
    moldItems(client, asked),
  ]);

  return {
    items: body.targets.map((target, index) => {
      const lineTarget = lineTargets[index];
      const changeover = (itemId: bigint): Changeover => changeoverOf(
        itemId, lineTarget === null ? undefined : mapOf(lineTarget.lineId, itemId), moldItemKeys.has(pairKey(BigInt(target.plantId), itemId)),
      );
      const last = lineTarget === null ? null : lastPlans.get(lineTarget);
      const stopPct = target.productionLineId == null ? 0 : stopPctOf.get(BigInt(target.productionLineId)) ?? 0;
      return {
        plantId: target.plantId,
        productionLineId: target.productionLineId ?? null,
        from: target.from,
        to: target.to,
        days: target.capacity === undefined
          ? days[index]
          : withCapacity(
            days[index], timezones.get(BigInt(target.plantId)) as string, shiftsByPlant.get(BigInt(target.plantId)) ?? [],
            target.processId == null ? [] : [processOf.get(BigInt(target.processId))?.process_type_code as string], target.capacity, stopPct,
          ),
        ...(lineTarget === null ? {} : { expectedStopPct: stopPct }),
        ...(lineTarget === null || target.itemIds === undefined ? {} : { changeovers: lineTarget.itemIds.map(changeover) }),
        ...(lineTarget === null ? {} : {
          lastPlanBefore: last == null ? null : {
            planDate: last.planDate,
            shiftId: last.shiftId === null ? null : Number(last.shiftId),
            itemId: Number(last.itemId),
            moldId: changeover(last.itemId).moldId,
          },
        }),
      };
    }),
  };
}

function targetErrors(
  target: Target,
  path: string,
  timezones: Map<bigint, string>,
  plantOfLine: Map<bigint, bigint>,
  knownItems: Set<bigint>,
  processOf: Map<bigint, { plant_id: bigint }>,
): ErrorItem[] {
  const errors: ErrorItem[] = [];
  const invalid = (field: string, message: string): void => {
    errors.push({ scope: 'field', field: `${path}.${field}`, code: ERROR_CODE.INVALID, message });
  };
  if (target.from > target.to) errors.push({ scope: 'field', field: `${path}.to`, code: ERROR_CODE.RANGE, message: '종료일이 시작일보다 앞입니다.' });
  else if (daysBetween(target.from, target.to) > MAX_DAYS) errors.push({ scope: 'field', field: `${path}.to`, code: ERROR_CODE.RANGE, message: `기간은 ${MAX_DAYS}일 이하로 나눠 물으세요.` });
  if (!timezones.has(BigInt(target.plantId))) invalid('plantId', '없는 공장입니다.');
  else if (target.productionLineId != null && plantOfLine.get(BigInt(target.productionLineId)) !== BigInt(target.plantId)) {
    invalid('productionLineId', '그 공장의 생산 라인이 아닙니다.');
  }
  if (target.processId != null && processOf.get(BigInt(target.processId))?.plant_id !== BigInt(target.plantId)) invalid('processId', '그 공장의 공정이 아닙니다.');
  if (target.itemIds !== undefined) {
    if (target.productionLineId == null || target.capacity === undefined) invalid('itemIds', '품목 전환 시간은 생산 라인과 최대 수량(capacity)을 함께 물을 때만 받습니다.');
    target.itemIds.forEach((itemId, at) => {
      if (!knownItems.has(BigInt(itemId))) invalid(`itemIds[${at}]`, '없는 품목입니다.');
    });
  }
  return errors;
}

/** 최대 수량을 물은 공장의 사용 중 교대와 그 휴식 — 시작 시각 순(근무일은 가장 이른 교대에서 시작하므로 그대로 근무일 안의 순서다). */
async function capacityShifts(client: Prisma.TransactionClient, targets: readonly Target[]): Promise<Map<bigint, PlantShift[]>> {
  const plantIds = [...new Set(targets.flatMap((target) => (target.capacity === undefined ? [] : [BigInt(target.plantId)])))];
  const rows = plantIds.length === 0 ? [] : await client.shift.findMany({
    where: { plant_id: { in: plantIds }, is_active: true },
    select: { shift_id: true, plant_id: true, process_type_code: true, start_time: true, end_time: true, shift_break: { select: { start_time: true, end_time: true } } },
    orderBy: [{ start_time: 'asc' }, { shift_id: 'asc' }],
  });
  const result = new Map<bigint, PlantShift[]>();
  for (const row of rows) {
    result.set(row.plant_id, [...(result.get(row.plant_id) ?? []), {
      shiftId: row.shift_id,
      process_type_code: row.process_type_code,
      startTime: timeOfColumn(row.start_time),
      endTime: timeOfColumn(row.end_time),
      breaks: row.shift_break.map((item) => ({ startTime: timeOfColumn(item.start_time), endTime: timeOfColumn(item.end_time) })),
    }]);
  }
  return result;
}

/** 최대 수량은 공정 유형으로 좁힌 교대로 세고, 근무일 창은 공장 전체 교대로 잡는다(사용자 결정 2026-12-16). */
function withCapacity(
  days: readonly PlanningCalendarDay[],
  timezone: string,
  plantShifts: readonly PlantShift[],
  processTypeCodes: readonly string[],
  capacity: { cycleTimeSec: number; decimalScale: number; cycleQty?: number },
  stopPct: number,
): ResolvedDay[] {
  const shifts = shiftsForProcessTypes(plantShifts, processTypeCodes);
  const dayStart = dayStartOf(plantShifts.map((shift) => shift.startTime));
  const quantity = (seconds: number): number => cycleTimeCapacity(seconds, capacity.cycleTimeSec, capacity.decimalScale, capacity.cycleQty ?? 1, stopPct);
  return days.map((day) => {
    const partial = day.statusCode === 'PARTIAL' && day.startTime !== null && day.endTime !== null ? { startTime: day.startTime, endTime: day.endTime } : null;
    return {
      ...day,
      capacityQty: quantity(dayAvailableSeconds(day.date, timezone, shifts, partial, dayStart)),
      shifts: shifts.map((shift) => {
        const availableSeconds = shiftAvailableSeconds(day.date, timezone, shift, partial);
        return { shiftId: Number(shift.shiftId), availableSeconds, capacityQty: quantity(availableSeconds) };
      }),
    };
  });
}
