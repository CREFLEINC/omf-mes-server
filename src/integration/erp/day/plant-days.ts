import { timeOfColumn, zonedToUtc } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';
import { lastCutoff } from '../move-day/move-day-close';

const MIDNIGHT = '00:00:00';

/** 한 공장의 ERP 하루 — 자정을 넘는 교대 가운데 가장 늦게 끝나는 시각에 시작해 다음 날 그 시각에 닫는다(없으면 자정). */
export interface PlantDay {
  plantId: bigint;
  plantCode: string;
  timezone: string;
  closeTime: string;
  /** 이 시각 앞에 생긴 것까지 보낼 차례다. */
  dueBefore: Date;
}

/**
 * 공장마다 하루가 닫히는 시각은 달라도 보내는 때는 하나다 — 그 날이 모든 공장에서 닫힌 뒤다. 자정에 닫는 공장이 먼저 보내면,
 * 아직 닫지 않은 공장에서 만들어 그날 넘긴 제품이 ERP 에 생산입고보다 먼저 이동으로 들어간다.
 */
export async function plantDays(prisma: Pick<PrismaService, 'plant'>, now: Date): Promise<Map<bigint, PlantDay>> {
  const plants = (await prisma.plant.findMany({
    select: {
      plant_id: true, plant_code: true, timezone_code: true,
      shift: { where: { crosses_midnight: true, is_active: true }, select: { end_time: true } },
    },
  })).map((plant) => ({
    plantId: plant.plant_id, plantCode: plant.plant_code, timezone: plant.timezone_code,
    closeTime: plant.shift.map((shift) => timeOfColumn(shift.end_time)).sort().at(-1) ?? MIDNIGHT,
  }));
  const [closed] = plants.map((plant) => lastCutoff(now, plant.timezone, plant.closeTime).date).sort();
  return new Map(plants.map((plant) => [plant.plantId, { ...plant, dueBefore: zonedToUtc(closed, plant.closeTime, plant.timezone) }]));
}

/** 그 시각에 한 일이 든 하루의 시작 날짜 — ERP 전표 날짜다. 새벽에 한 일은 야간조가 시작한 날이다(사용자 결정 2026-12-25). */
export function sendDateOf(at: Date, day: Pick<PlantDay, 'timezone' | 'closeTime'>): string {
  return lastCutoff(at, day.timezone, day.closeTime).date;
}
