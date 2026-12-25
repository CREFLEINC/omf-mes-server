import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../common/errors';
import { PRODUCTION_WAREHOUSE } from '../core/material-issue/production-warehouse';
import { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';

export const MOBILE_INPUT_WAREHOUSE_MESSAGE = '생산 창고를 작업 창고로 고른 기기에서만 자재 투입을 할 수 있습니다.';

/**
 * PDA 생산 자재 투입(사용자 결정 2026-12-26) — 지금 작업 창고(`X-Warehouse-Id` · 없으면 기본 창고)가 생산 창고인 PDA 만 투입 경로를 연다.
 * PDA 는 공정 배정이 없어 W/O 는 단말 공장으로만 가른다 — 한 공장의 모든 라인이 같은 생산 창고들을 쓴다(`production-warehouse.ts`).
 */
export async function assertMobileInputTerminal(prisma: PrismaService, terminal: TerminalContext): Promise<void> {
  const warehouseId = terminal.warehouseId ?? null;
  const row = warehouseId === null ? null : await prisma.warehouse.findFirst({
    where: { warehouse_id: warehouseId, plant_id: terminal.plantId, warehouse_type_code: PRODUCTION_WAREHOUSE, is_active: true },
    select: { warehouse_id: true },
  });
  if (row !== null) return;
  throw new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: MOBILE_INPUT_WAREHOUSE_MESSAGE },
  ]);
}
