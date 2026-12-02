/**
 * 한 번만 돌리는 자료 고치기(사용자 2026-12-02) — 배포 전 W/O 의 계획 시각을 교대 시작~끝으로 다시 계산한다.
 * 표준 C/T 로 끝을 늘이던 옛 규칙(#322)과 교대 칸 전의 08:00 근무일로 만든 W/O 가 대상이다.
 *
 * 대상: 배포 전(`released_at IS NULL`)이고 끝나지 않은(취소·완료·마감 아님) W/O 가운데 생산계획이 있는 것 전부.
 * 사람이 고친 시각도 덮는다 — W/O 에 SYSTEM/USER 칸이 없어 가를 수 없다(사용자 결정). 배포된 W/O 는 그대로 둔다.
 * 창은 계획 확정과 같다: W/O 교대 → 없으면 계획 교대 → 없으면 계획일의 근무일 하루(가장 이른 사용 중 교대 시작, 없으면 08:00).
 * ⛔ SQL 의 시간대 변환을 쓰지 않는다(CLAUDE.md) — 순간을 앱 함수로 계산해 그 값을 그대로 쓴다.
 *
 *   pnpm exec ts-node --transpile-only prisma/data-fix/20261202-work-order-shift-window.ts           # 바뀔 W/O 만 보인다
 *   pnpm exec ts-node --transpile-only prisma/data-fix/20261202-work-order-shift-window.ts --sql     # 다른 DB 에서 돌릴 UPDATE 문
 *   pnpm exec ts-node --transpile-only prisma/data-fix/20261202-work-order-shift-window.ts --apply   # DATABASE_URL 에 고친다
 */
import { PrismaClient } from '@prisma/client';

import { RELEASED_WORK_ORDER_STATUSES } from '../../src/core/work-order';
import { PlanWindow, dayStartOf, dayWindow, shiftWindow, timeOfColumn } from '../../src/planning/production-plan/plan-window';

interface ShiftTimes { shift_id: bigint; plant_id: bigint; start_time: Date; end_time: Date; is_active: boolean }

export function systemWindow(planDate: Date, shift: ShiftTimes | undefined, plantShifts: readonly ShiftTimes[], timezone: string): PlanWindow {
  const date = planDate.toISOString().slice(0, 10);
  if (shift !== undefined) return shiftWindow(date, { startTime: timeOfColumn(shift.start_time), endTime: timeOfColumn(shift.end_time) }, timezone);
  return dayWindow(date, dayStartOf(plantShifts.filter((row) => row.is_active).map((row) => timeOfColumn(row.start_time))), timezone);
}

const out = (line: string): void => void process.stdout.write(`${line}\n`);

async function main(): Promise<void> {
  const mode = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--sql') ? 'sql' : 'dry-run';
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.work_order.findMany({
      where: { released_at: null, status_code: { notIn: RELEASED_WORK_ORDER_STATUSES }, production_plan_id: { not: null } },
      select: {
        work_order_id: true, work_order_no: true, planned_shift_id: true, planned_start_at: true, planned_end_at: true,
        production_plan: { select: { plan_date: true, planned_shift_id: true, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
      },
      orderBy: { work_order_id: 'asc' },
    });
    const shifts = await prisma.shift.findMany({ select: { shift_id: true, plant_id: true, start_time: true, end_time: true, is_active: true } });
    const changes = rows.flatMap((row) => {
      const plan = row.production_plan;
      if (plan === null) return [];
      const shiftId = row.planned_shift_id ?? plan.planned_shift_id;
      const plantId = plan.production_order.plant_id;
      const window = systemWindow(plan.plan_date, shifts.find((shift) => shift.shift_id === shiftId), shifts.filter((shift) => shift.plant_id === plantId), plan.production_order.plant.timezone_code);
      const same = row.planned_start_at?.getTime() === window.plannedStartAt.getTime() && row.planned_end_at?.getTime() === window.plannedEndAt.getTime();
      return same ? [] : [{ row, window }];
    });

    for (const { row, window } of changes) {
      const from = `${row.planned_start_at?.toISOString() ?? '-'} ~ ${row.planned_end_at?.toISOString() ?? '-'}`;
      const to = `${window.plannedStartAt.toISOString()} ~ ${window.plannedEndAt.toISOString()}`;
      if (mode === 'sql') {
        out(`UPDATE production.work_order SET planned_start_at = '${window.plannedStartAt.toISOString()}', planned_end_at = '${window.plannedEndAt.toISOString()}', version_no = version_no + 1 WHERE work_order_id = ${row.work_order_id} AND released_at IS NULL; -- ${row.work_order_no} ${from}`);
      } else {
        out(`${row.work_order_no}  ${from}  →  ${to}`);
      }
    }
    if (mode === 'apply') {
      await prisma.$transaction(changes.map(({ row, window }) => prisma.work_order.updateMany({
        where: { work_order_id: row.work_order_id, released_at: null },
        data: { planned_start_at: window.plannedStartAt, planned_end_at: window.plannedEndAt, version_no: { increment: 1 } },
      })));
    }
    if (mode !== 'sql') out(`${mode === 'apply' ? '고침' : '고칠 대상'} ${changes.length}건 (배포 전 W/O ${rows.length}건 중)`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void main();
