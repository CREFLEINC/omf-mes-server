import type { Request } from 'express';

import { outOfTerminalScope } from '../../auth/terminal-access';
import type { TerminalContext } from '../../auth/terminal-context';
import { assertMobileInputTerminal } from '../../auth/terminal-mobile-input-scope';
import { forceQuery, nonempty, positiveId, requirePlantQuery } from '../../auth/terminal-query';
import { assertTerminalEquipment } from '../../maintenance/terminal-access/terminal-maintenance-read-scope';
import { PrismaService } from '../../prisma/prisma.service';
import { IN_SERVICE } from '../../production/terminal-access/terminal-production-scope';

export async function assertTerminalMdmReadScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  const query = request.query as Record<string, unknown>;
  const plantId = terminal.plantId;
  const mobile = terminal.terminalTypeCode === 'MOBILE';
  switch (key) {
    case 'GET /mdm/workers':
      if (terminal.terminalTypeCode === 'POP' && !nonempty(query.workerNo)
        && positiveId(query.plantId) !== plantId) throw outOfTerminalScope();
      requirePlantQuery(request, plantId);
      break;
    case 'GET /mdm/terminals/{terminalId}':
    case 'GET /mdm/terminals/{terminalId}/processes':
      if (positiveId(request.params.terminalId) !== terminal.terminalId) throw outOfTerminalScope();
      break;
    case 'GET /mdm/equipments/{equipmentId}/inspection-items': {
      await assertTerminalEquipment(prisma, terminal, request.params.equipmentId, true);
      break;
    }
    case 'GET /mdm/locations': {
      // 라벨 스캔은 창고 없이 코드 한 건으로 찾는다(#292 · omf-all-around#468) — 공장 좁힘은 목록 서비스가 단말 공장으로 한다.
      // 번호로 집는 조회(`locationIds`)도 같다 — 서비스가 단말 공장 위치만 낸다.
      if (query.warehouseId === undefined && (nonempty(query.locationCode) || nonempty(query.locationIds))) break;
      const warehouseId = positiveId(query.warehouseId);
      const warehouse = warehouseId === null ? null : await prisma.warehouse.findFirst({
        where: { warehouse_id: warehouseId, plant_id: plantId },
        select: { warehouse_id: true },
      });
      if (!warehouse) throw outOfTerminalScope();
      break;
    }
    case 'GET /mdm/locations/{locationId}':
    case 'GET /mdm/locations/{locationId}/items': {
      const locationId = positiveId(request.params.locationId);
      const location = locationId === null ? null : await prisma.location.findFirst({
        where: { location_id: locationId, warehouse: { plant_id: plantId } },
        select: { location_id: true },
      });
      if (!location) throw outOfTerminalScope();
      break;
    }
    case 'GET /mdm/molds':
      if (mobile) await assertMobileInputTerminal(prisma, terminal);
      requirePlantQuery(request, plantId);
      break;
    case 'GET /mdm/shifts': {
      requirePlantQuery(request, plantId);
      // 쓰지 않는 교대의 시각으로 확인 창이 뜨지 않게 — 단말은 사용 중인 교대만 읽는다. 공정이 있는 단말은 그 공정들의 교대만
      // (조립 POP 에 사출 교대 시작 확인 창이 뜨지 않게 · 사용자 결정 2026-12-16), 공정이 없으면 공장 교대 전부다.
      const processes = await prisma.terminal_process.findMany({
        where: { terminal_id: terminal.terminalId }, select: { process: { select: { process_type_code: true } } },
      });
      const types = [...new Set(processes.map((row) => row.process.process_type_code))];
      forceQuery(request, { includeInactive: undefined, processTypeCode: types.length === 0 ? undefined : types.join(',') });
      break;
    }
    case 'GET /mdm/equipments':
      requirePlantQuery(request, plantId);
      if (terminal.terminalTypeCode === 'POP') forceQuery(request, { statusCode: IN_SERVICE, includeInactive: undefined });
      break;
    case 'GET /mdm/molds/{moldId}': {
      if (mobile) await assertMobileInputTerminal(prisma, terminal);
      const moldId = positiveId(request.params.moldId);
      const mold = moldId === null ? null : await prisma.mold.findFirst({
        where: { mold_id: moldId, plant_id: plantId },
        select: { mold_id: true },
      });
      if (!mold) throw outOfTerminalScope();
      break;
    }
    case 'GET /mdm/items':
    case 'GET /mdm/item-texts':
    case 'GET /mdm/items/{itemId}':
    case 'GET /mdm/partners':
    case 'GET /mdm/code-values':
    case 'GET /mdm/uoms':
    case 'GET /mdm/warehouses':
      break;
    default:
      throw outOfTerminalScope();
  }
}
