import type { Request } from 'express';

import { outOfTerminalScope } from '../../auth/terminal-access';
import type { TerminalContext } from '../../auth/terminal-context';
import { positiveId } from '../../auth/terminal-query';
import { PrismaService } from '../../prisma/prisma.service';
import { NEIGHBOR_EQUIPMENT } from '../../production/terminal-access/terminal-production-scope';

export async function assertTerminalMaintenanceReadScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  const query = request.query as Record<string, unknown>;
  switch (key) {
    case 'GET /maintenance/breakdowns':
    case 'GET /maintenance/inspections':
      await assertTerminalEquipment(prisma, terminal, query.equipmentId, true);
      break;
    case 'GET /maintenance/downtimes':
    case 'GET /maintenance/downtimes/summary':
      await assertTerminalEquipment(prisma, terminal, query.equipmentId);
      break;
    default:
      throw outOfTerminalScope();
  }
}

/**
 * POP 은 자기 설비를 읽는다. `precheck` 는 작업 전 점검 게이트가 쓰는 설비 읽기다 — 작업 시작과 같은 범위라
 * 설비 있는 POP 도 단말 공장의 가동 설비(옆 설비로 시작 · 장부 P-123)를, 설비 없는 POP 은 W/O 가 없는 이 읽기에서
 * 단말 공장 안의 설비를 읽는다.
 */
export async function assertTerminalEquipment(
  prisma: PrismaService, terminal: TerminalContext, value: unknown, precheck = false,
): Promise<void> {
  const id = positiveId(value);
  if (id === null) throw outOfTerminalScope();
  const own = terminal.terminalTypeCode !== 'POP' || id === terminal.equipmentId;
  if (!own && !precheck) throw outOfTerminalScope();
  const neighbor = !own && terminal.equipmentId !== null;
  const row = await prisma.equipment.findFirst({
    where: { equipment_id: id, plant_id: terminal.plantId, ...(neighbor ? NEIGHBOR_EQUIPMENT : {}) },
    select: { equipment_id: true },
  });
  if (!row) throw outOfTerminalScope();
}
