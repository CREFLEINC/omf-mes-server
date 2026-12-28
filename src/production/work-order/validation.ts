import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RELEASED_WORK_ORDER_STATUSES, UsableResource, unusable } from '../../core/work-order';
import { localDate } from '../../planning/production-plan/plan-window';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import { sameLine } from './equipment-occupancy';
import { MOLD_DOUBLE_BOOKED, moldIdsOf, moldWhere, otherLineWhere } from './mold-occupancy';

/**
 * 4M 배정 유효성 점검 — 계약 `GET /production/work-orders/{workOrderId}/validation`.
 *
 * ⛔ 규칙은 I-6.md §7-4 · 화면 `W-02-03` §4-C 표의 여섯 중 **다섯뿐**이다 — #4 작업자 자격은
 * 작업자 자격 기능과 함께 없앴다(omf-all-around#373). #7 금형 중복은 표 밖인데 사용자 지시(2026-12-02)로 더했다. 특히 **근무조 겹침 규칙은 없다** — 표에 없는 것을
 * 지어내지 않는다. `code` 는 계약이 값 목록을 주지 않아
 * (`example: "값"`) 우리가 짓는다. 저장하지 않는다(GET) — 상태 전이가 아니다.
 * ⚠ 자원은 **두 축의 합집합**이다 — `work_order.planned_*` 칸(화면의 단일 배정 UI)과
 * `work_order_resource_assignment` 의 `EQUIPMENT`·`MOLD` 행(계약이 세운 N 배정).
 * 한쪽만 보면 화면이 배정한 자원이 점검에서 빠진다. 같은 자원은 `(유형, id)` 로 접고,
 * `field` 는 어느 축에서 왔든 요청 칸 이름 그대로다(계약 `field` 의 뜻).
 */

export type ValidationSeverity = 'BLOCK' | 'WARN';
export interface ValidationFinding { severity: ValidationSeverity; field: string; code: string; message: string }
export interface ValidationReport { passed: boolean; findings: ValidationFinding[] }
export interface ValidationSummary { passed: boolean; blockCount: number; warnCount: number; findings?: ValidationFinding[] }

export type Usable = UsableResource;
export interface EquipmentFacts extends Usable { equipment_id: bigint; calibration_required: boolean; calibration_due_date: Date | null }
export interface MoldFacts extends Usable { mold_id: bigint; guaranteed_shot_count: bigint | null; current_shot_count: bigint }
export interface PlanWindow { planned_start_at: Date | null; planned_end_at: Date | null }
export interface RivalWindow extends PlanWindow { planned_equipment_id: bigint | null; production_line_id: bigint | null; work_order_id?: bigint }
export interface MoldRivalWindow extends PlanWindow { mold_id: bigint; production_line_id: bigint | null; work_order_id?: bigint; work_order_no?: string }

/** #1 설비 가동 상태. */
export function checkEquipment(ids: bigint[], facts: Map<bigint, EquipmentFacts>): ValidationFinding[] {
  return ids
    .filter((id) => unusable(facts.get(id)))
    .map((id) => finding('BLOCK', 'EQUIPMENT_NOT_IN_SERVICE', 'plannedEquipmentId', `설비(${id})가 가동 상태가 아닙니다.`));
}

/** #2 금형 상태. */
export function checkMold(ids: bigint[], facts: Map<bigint, MoldFacts>): ValidationFinding[] {
  return ids
    .filter((id) => unusable(facts.get(id)))
    .map((id) => finding('BLOCK', 'MOLD_NOT_IN_SERVICE', 'plannedMoldId', `금형(${id})이 가동 상태가 아닙니다.`));
}

/** #3 설비 교정 만료 — 「오늘」은 UTC 날짜다(`@db.Date` · 타임존 캐스팅 금지 · CLAUDE.md). */
export function checkCalibration(ids: bigint[], facts: Map<bigint, EquipmentFacts>, today: Date): ValidationFinding[] {
  return ids
    .filter((id) => {
      const fact = facts.get(id);
      // 마스터에 없는 설비는 #1 이 이미 BLOCK 을 냈다 — 같은 자원에 두 번 적지 않는다.
      if (fact === undefined || !fact.calibration_required) return false;
      return fact.calibration_due_date === null || fact.calibration_due_date < today;
    })
    .map((id) => finding('WARN', 'EQUIPMENT_CALIBRATION_EXPIRED', 'plannedEquipmentId', `설비(${id})의 교정 기한이 지났습니다.`));
}

/** #5 금형 수명 — `guaranteed_shot_count` 가 NULL 이면 판정하지 않는다(보증 타수를 모른다). */
export function checkMoldLife(ids: bigint[], facts: Map<bigint, MoldFacts>): ValidationFinding[] {
  return ids
    .filter((id) => {
      const fact = facts.get(id);
      return fact?.guaranteed_shot_count != null && fact.current_shot_count >= fact.guaranteed_shot_count;
    })
    .map((id) => finding('WARN', 'MOLD_LIFE_EXCEEDED', 'plannedMoldId', `금형(${id})이 보증 타수를 넘었습니다.`));
}

/**
 * #6 설비 중복 배정 — 반열림 구간 `[start, end)` 겹침. 자기 W/O 든 상대 W/O 든 두 시각이 다
 * 있어야 판정한다(도출하지 않는 쪽). 같은 라인끼리는 보지 않는다(`equipment-occupancy.ts`).
 * 상대 후보는 `rivalWindows` 가 설비를 더는 붙잡지 않는 W/O(취소·마감·완료)를 빼고 가져온다(omf-all-around#219).
 */
export function checkDoubleBooked(ids: bigint[], self: LineWindow, rivals: RivalWindow[]): ValidationFinding[] {
  const { planned_start_at: start, planned_end_at: end } = self;
  if (start === null || end === null) return [];

  const overlaps = (rival: RivalWindow, id: bigint): boolean =>
    rival.planned_equipment_id === id &&
    !sameLine(self.production_line_id, rival.production_line_id) &&
    rival.planned_start_at !== null &&
    rival.planned_end_at !== null &&
    start < rival.planned_end_at &&
    rival.planned_start_at < end;

  return ids
    .filter((id) => rivals.some((rival) => overlaps(rival, id)))
    .map((id) => finding('BLOCK', 'EQUIPMENT_DOUBLE_BOOKED', 'plannedEquipmentId', `설비(${id})가 같은 시간대의 다른 라인 MES W/O 에 배정돼 있습니다.`));
}

/**
 * #7 금형 중복 배정 — 다른 라인의 W/O 가 겹치는 시간에 같은 금형을 쓴다(사용자 2026-12-02). 같은 라인끼리는 보지 않는다.
 * 라인이 빈 쪽은 라인이 있는 상대와 다른 라인이다 — 저장의 409(`mold-occupancy.ts`)와 같은 판정이다.
 */
export function checkMoldDoubleBooked(ids: bigint[], self: LineWindow, rivals: MoldRivalWindow[]): ValidationFinding[] {
  return ids
    .filter((id) => rivals.some((rival) => moldOverlaps(self, rival, id)))
    .map((id) => finding('BLOCK', MOLD_DOUBLE_BOOKED, 'plannedMoldId', moldMessage(id)));
}

export type LineWindow = PlanWindow & { production_line_id: bigint | null };

export function moldOverlaps(self: LineWindow, rival: MoldRivalWindow, id: bigint): boolean {
  const { planned_start_at: start, planned_end_at: end } = self;
  return start !== null && end !== null &&
    rival.mold_id === id && rival.production_line_id !== self.production_line_id &&
    rival.planned_start_at !== null && rival.planned_end_at !== null &&
    start < rival.planned_end_at && rival.planned_start_at < end;
}

export const moldMessage = (id: bigint): string => `금형(${id})이 같은 시간대의 다른 라인 MES W/O 에 배정돼 있습니다.`;

/** 같은 report 를 세고 `findings` 만 버린다(PR ② `releasable` ⓒ). */
export function summarize(report: ValidationReport): ValidationSummary {
  const blockCount = report.findings.filter((item) => item.severity === 'BLOCK').length;
  return { passed: report.passed, blockCount, warnCount: report.findings.length - blockCount };
}

/** 목록 `withValidation` — 배포 화면이 W/O 마다 점검을 다시 묻지 않게 걸린 내용도 싣는다(사용자 결정 2026-12-26). */
export const summaryWithFindings = (report: ValidationReport): ValidationSummary => ({ ...summarize(report), findings: report.findings });

/** 없는 W/O 는 404 다(계약 선언). 403 은 권한 가드가 이미 본다. */
export async function validateWorkOrder(prisma: PrismaService, workOrderId: number): Promise<ValidationReport> {
  const report = (await validateWorkOrders(prisma, [BigInt(workOrderId)])).get(BigInt(workOrderId));
  if (report === undefined) throw new NotFoundException('없는 MES W/O 입니다.');
  return report;
}

/**
 * 여러 W/O 를 한 번에 점검한다 — W/O 수와 상관없이 질의는 같은 몇 개다(성능 #1395 1단계 H). 없는 id 는 결과에 없다.
 * 상대 창은 W/O 들의 자원 합집합으로 자기 제외·라인 조건 없이 한 번 읽고 W/O 마다 메모리에서 거른다 —
 * 라인 조건(`otherLineWhere`)은 `moldOverlaps` 가 같은 뜻으로 다시 본다.
 */
export async function validateWorkOrders(prisma: PrismaService, workOrderIds: bigint[]): Promise<Map<bigint, ValidationReport>> {
  if (workOrderIds.length === 0) return new Map();
  const orders = await resourcesOf(prisma, workOrderIds);
  const equipmentIds = [...new Set(orders.flatMap((order) => order.equipmentIds))];
  const moldIds = [...new Set(orders.flatMap((order) => order.moldIds))];

  const [equipments, molds, rivals, moldRivals] = await Promise.all([
    when(equipmentIds, () => prisma.equipment.findMany({
      where: { equipment_id: { in: equipmentIds } },
      select: { equipment_id: true, status_code: true, is_active: true, calibration_required: true, calibration_due_date: true },
    })),
    when(moldIds, () => prisma.mold.findMany({
      where: { mold_id: { in: moldIds } },
      select: { mold_id: true, status_code: true, is_active: true, guaranteed_shot_count: true, current_shot_count: true },
    })),
    rivalWindows(prisma, null, equipmentIds),
    moldRivalWindows(prisma, null, moldIds),
  ]);

  const byEquipment = new Map(equipments.map((item) => [item.equipment_id, item]));
  const byMold = new Map(molds.map((item) => [item.mold_id, item]));
  const rivalsOf = groupBy(rivals, (item) => item.planned_equipment_id);
  const moldRivalsOf = groupBy(moldRivals, (item) => item.mold_id);
  const now = new Date();
  return new Map(orders.map(({ row, equipmentIds: ownEquipment, moldIds: ownMolds }) => {
    const others = <T extends { work_order_id?: bigint }>(byId: Map<bigint | null, T[]>, ids: bigint[]): T[] =>
      ids.flatMap((id) => byId.get(id) ?? []).filter((item) => item.work_order_id !== row.work_order_id);
    // W/O 의 공장 — 생산계획의 ERP W/O 공장, 없으면 라인의 공장(일별 실적과 같은 순서). 「오늘」은 W/O 마다 제 공장 날짜다.
    const timezone = row.production_plan?.production_order.plant.timezone_code ?? row.production_line?.plant.timezone_code ?? null;
    const findings = [
      ...checkEquipment(ownEquipment, byEquipment),
      ...checkMold(ownMolds, byMold),
      ...checkCalibration(ownEquipment, byEquipment, localToday(now, timezone)),
      ...checkMoldLife(ownMolds, byMold),
      ...checkDoubleBooked(ownEquipment, row, others(rivalsOf, ownEquipment)),
      ...checkMoldDoubleBooked(ownMolds, row, others(moldRivalsOf, ownMolds)),
    ];
    return [row.work_order_id, { passed: findings.every((item) => item.severity !== 'BLOCK'), findings }];
  }));
}

/** 자원은 `planned_*` 칸과 배정 행의 합집합이다(파일 머리 ⚠). 같은 자원은 접고, 단일 칸 → 배정 순서를 지킨다. */
async function resourcesOf(prisma: PrismaService, workOrderIds: bigint[]) {
  const [rows, assignments] = await Promise.all([
    prisma.work_order.findMany({
      where: { work_order_id: { in: workOrderIds } },
      select: {
        work_order_id: true, planned_equipment_id: true, planned_mold_id: true,
        planned_start_at: true, planned_end_at: true, production_line_id: true,
        production_plan: { select: { production_order: { select: { plant: { select: { timezone_code: true } } } } } },
        production_line: { select: { plant: { select: { timezone_code: true } } } },
      },
    }),
    prisma.work_order_resource_assignment.findMany({
      where: { work_order_id: { in: workOrderIds } },
      select: { work_order_id: true, resource_type_code: true, equipment_id: true, mold_id: true },
    }),
  ]);

  const assignmentsOf = groupBy(assignments, (item) => item.work_order_id);
  return rows.map((row) => {
    const own = assignmentsOf.get(row.work_order_id) ?? [];
    const union = (single: bigint | null, type: string, pick: (item: (typeof own)[number]) => bigint | null): bigint[] => [
      ...new Set([single, ...own.filter((item) => item.resource_type_code === type).map(pick)].filter((id) => id !== null)),
    ];
    return { row, equipmentIds: union(row.planned_equipment_id, 'EQUIPMENT', (item) => item.equipment_id), moldIds: union(row.planned_mold_id, 'MOLD', (item) => item.mold_id) };
  });
}

/**
 * 겹침 판정 자체는 순수 함수가 한다 — 여기서는 후보만 좁힌다(같은 산수를 두 곳에 두지 않는다). 4M 추천도 이 조회를 쓴다.
 * `workOrderId` 가 null 이면 자기를 빼지 않는다 — 묶음 점검이 W/O 마다 메모리에서 뺀다.
 */
export function rivalWindows(prisma: Pick<Prisma.TransactionClient, 'work_order'>, workOrderId: number | null, equipmentIds: bigint[]): Promise<RivalWindow[]> | RivalWindow[] {
  return when(equipmentIds, () => prisma.work_order.findMany({
    where: rivalWindowsWhere(workOrderId, equipmentIds),
    select: { work_order_id: true, production_line_id: true, planned_equipment_id: true, planned_start_at: true, planned_end_at: true,
      work_order_resource_assignment: { where: { resource_type_code: 'EQUIPMENT' }, select: { equipment_id: true } } },
  }).then(rows => rows.flatMap(row => [...new Set([row.planned_equipment_id, ...(row.work_order_resource_assignment ?? []).map(resource => resource.equipment_id)])]
    .filter((id): id is bigint => id !== null)
    .map(id => ({ planned_equipment_id: id, production_line_id: row.production_line_id, planned_start_at: row.planned_start_at, planned_end_at: row.planned_end_at, work_order_id: row.work_order_id })))));
}

/** 금형 중복 상대 후보 — 같은 금형을 쓰는 다른 라인의 끝나지 않은 W/O. 계획 제안은 공정마다 라인이 달라 라인을 넘기지 않고(`undefined`) 다 받는다. */
export function moldRivalWindows(prisma: Pick<Prisma.TransactionClient, 'work_order'>, workOrderId: number | null, moldIds: bigint[], lineId?: bigint | null): Promise<MoldRivalWindow[]> | MoldRivalWindow[] {
  return when(moldIds, () => prisma.work_order.findMany({
    where: { AND: [
      { ...(workOrderId === null ? {} : { work_order_id: { not: BigInt(workOrderId) } }), planned_start_at: { not: null }, planned_end_at: { not: null }, status_code: { notIn: RELEASED_WORK_ORDER_STATUSES } },
      moldWhere(moldIds), lineId === undefined ? {} : otherLineWhere(lineId),
    ] },
    select: { work_order_id: true, work_order_no: true, planned_start_at: true, planned_end_at: true, production_line_id: true, planned_mold_id: true,
      work_order_resource_assignment: { where: { resource_type_code: 'MOLD' }, select: { mold_id: true } } },
    orderBy: { work_order_id: 'asc' },
  }).then((rows) => rows.flatMap((row) => moldIdsOf(row).map((moldId) => ({
    mold_id: moldId, production_line_id: row.production_line_id, planned_start_at: row.planned_start_at, planned_end_at: row.planned_end_at,
    work_order_id: row.work_order_id, work_order_no: row.work_order_no,
  })))));
}

/**
 * 중복 배정 상대 후보 — 같은 설비에 계획 시각이 둘 다 있는 다른 W/O.
 * 취소·마감·완료 W/O 는 설비를 더는 붙잡지 않아 뺀다(omf-all-around#219) — 4M 추천의 교대·작업자
 * «사용 중»과 같은 `RELEASED_WORK_ORDER_STATUSES` 한 벌이다.
 */
export function rivalWindowsWhere(workOrderId: number | null, equipmentIds: bigint[]): Prisma.work_orderWhereInput {
  return {
    ...(workOrderId === null ? {} : { work_order_id: { not: BigInt(workOrderId) } }),
    OR: [{ planned_equipment_id: { in: equipmentIds } }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: { in: equipmentIds } } } }],
    planned_start_at: { not: null },
    planned_end_at: { not: null },
    status_code: { notIn: RELEASED_WORK_ORDER_STATUSES },
  };
}

function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group === undefined) groups.set(key(item), [item]);
    else group.push(item);
  }
  return groups;
}

/** 배정이 없는 축은 질의하지 않는다 — `in: []` 를 던지면 빈 IN 절이 돈다. */
const when = <T>(ids: bigint[], query: () => Promise<T[]>): Promise<T[]> | T[] => (ids.length === 0 ? [] : query());

/**
 * 교정 기한을 견주는 「오늘」 — 공장 현지 날짜를 `@db.Date` 와 같은 UTC 자정 모양으로 낸다.
 * 공장을 모르면 현장 시간대의 오늘이다. UTC 날짜로 읽으면 현지 00:00~07:00 에 하루 이르다(omf-all-around#238).
 */
export function localToday(now: Date, timezone: string | null): Date {
  return new Date(timezone === null ? siteToday(now) : localDate(now, timezone));
}

const finding = (severity: ValidationSeverity, code: string, field: string, message: string): ValidationFinding =>
  ({ severity, field, code, message });
