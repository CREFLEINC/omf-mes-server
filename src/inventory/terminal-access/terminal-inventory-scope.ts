import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalContext } from '../../auth/terminal-context';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';

type TerminalType = 'POP' | 'MOBILE';

export interface TerminalInventoryScope {
  readonly plantId: bigint;
  readonly terminalId: bigint;
  readonly terminalTypeCode: TerminalType;
  readonly workerId?: bigint;
}

const ATTACHED_INVENTORY_SCOPE = Symbol('terminalInventoryScope');

/**
 * Inventory list queries do not all expose a plantId parameter.
 * The controller/service must consume this attached constraint before it queries rows;
 * accepting the request without that consumer would expose another plant's inventory.
 */
export function currentTerminalInventoryScope(request: Request): TerminalInventoryScope | undefined {
  return (request as Request & { [ATTACHED_INVENTORY_SCOPE]?: TerminalInventoryScope })[
    ATTACHED_INVENTORY_SCOPE
  ];
}

export async function assertTerminalInventoryScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  const query = request.query as Record<string, unknown>;
  const body = object(request.body);
  const plantId = terminal.plantId;
  const ownWarehouse = (value: unknown) => assertWarehouse(prisma, value, plantId);
  const ownLocation = (value: unknown) => assertLocation(prisma, value, plantId);
  const ownLot = (value: unknown) => assertLot(prisma, value, plantId);
  const ownCount = (value: unknown) => assertCount(prisma, value, plantId);
  const workerId = key.startsWith('POST ') || key.startsWith('PUT ')
    ? await assertActiveWorker(prisma, request.header('X-Worker-No'), plantId)
    : undefined;

  switch (key) {
    case 'GET /inventory/balances':
      // 화면(P-06-02)이 보이는 단말과 같은 기준이다 — 창고 없는 POP(생산 라인 단말)이 주소만으로 재고를 읽지 못한다.
      // 같은 공장의 다른 창고는 본다(지정 창고로 묶지 않는다).
      if (terminal.terminalTypeCode === 'POP' && (terminal.warehouseId ?? null) === null) throw denied();
      await Promise.all([
        optional(ownWarehouse, query.warehouseId), optional(ownLocation, query.locationId),
        optional(ownLocation, query.scopeLocationId), optional(ownLot, query.lotId),
      ]);
      break;
    case 'GET /inventory/material-stocks':
      // 재고 잔액과 같은 범위다 — 창고 없는 POP 은 못 읽고, 같은 공장의 다른 창고는 본다. 공장은 서비스가 단말 공장으로 고정한다.
      if ((terminal.warehouseId ?? null) === null) throw denied();
      await optional(ownWarehouse, query.warehouseId);
      break;
    case 'GET /inventory/transaction-lines':
      // 재고 잔액과 같은 범위다. 품목은 공장에 묶이지 않아 여기서 못 가른다 — 서비스가 단말 공장의 창고를 거친 줄로 좁힌다.
      if ((terminal.warehouseId ?? null) === null) throw denied();
      await Promise.all([optional(ownWarehouse, query.warehouseId), optional(ownLocation, query.locationId), optional(ownLot, query.lotId)]);
      break;
    case 'GET /inventory/warehouse-in-outs':
    case 'GET /inventory/warehouse-in-outs/{inventoryTransactionLineId}/lots':
      // 재고 조회와 같은 범위다 — 창고 없는 PDA 는 못 읽고, 같은 공장의 다른 창고는 본다(사용자 승인 2026-12-31).
      if ((terminal.warehouseId ?? null) === null) throw denied();
      await ownWarehouse(query.warehouseId);
      break;
    case 'GET /inventory/location-stocks':
    case 'GET /inventory/location-stock-zones':
      // 재고 잔액과 같은 범위다 — 창고 없는 POP 은 못 읽고, 같은 공장의 다른 창고는 본다.
      if ((terminal.warehouseId ?? null) === null) throw denied();
      await Promise.all([ownWarehouse(query.warehouseId), optional(ownLocation, query.scopeLocationId)]);
      break;
    case 'GET /inventory/counts':
      await optional(ownWarehouse, query.warehouseId);
      break;
    case 'GET /inventory/counts/{inventoryCountId}':
      await ownCount(request.params.inventoryCountId);
      break;
    case 'GET /inventory/counts/{inventoryCountId}/lines':
      await Promise.all([ownCount(request.params.inventoryCountId), optional(ownLocation, query.locationId)]);
      break;
    case 'PUT /inventory/counts/{inventoryCountId}/lines': {
      // 위치를 나누지 않은 창고는 한 위치가 수천 줄이다 — 줄마다 묻지 않고 모아서 한 번씩 센다(omf-mes-client#2815).
      const lines = array(body.lines).map(object);
      await Promise.all([
        ownCount(request.params.inventoryCountId),
        assertAllOwned([body.locationId, ...lines.map((line) => line.locationId)], (ids) =>
          prisma.location.count({ where: { location_id: { in: ids }, warehouse: { plant_id: plantId } } })),
        assertAllOwned(lines.map((line) => line.lotId).filter(given), (ids) =>
          prisma.lot.count({ where: { lot_id: { in: ids }, plant_id: plantId } })),
      ]);
      break;
    }
    case 'POST /inventory/adjustments':
      if (body.reasonCode !== 'HOPPER_MEASUREMENT') throw denied();
      await Promise.all([
        optional(ownCount, body.inventoryCountId),
        ...array(body.lines).flatMap((line) => [ownLocation(object(line).locationId), optional(ownLot, object(line).lotId)]),
      ]);
      break;
    case 'POST /inventory/stock-shortages':
    case 'POST /inventory/stock-shortages:cancel':
      // PDA 는 자기 창고의 재고만 묶고 푼다 — 위치 이동과 같은 범위다.
      if (terminal.warehouseId == null || await prisma.location.count({ where: { location_id: positiveId(body.locationId) ?? 0n, warehouse_id: terminal.warehouseId } }) === 0) throw denied();
      await optional(ownLot, body.lotId);
      break;
    default:
      throw denied();
  }

  Object.defineProperty(request, ATTACHED_INVENTORY_SCOPE, {
    value: Object.freeze({ plantId, terminalId: terminal.terminalId, terminalTypeCode: terminal.terminalTypeCode as TerminalType, workerId }),
    configurable: true,
  });
}

async function assertWarehouse(prisma: PrismaService, value: unknown, plantId: bigint): Promise<void> {
  const id = positiveId(value);
  if (id === null || !await prisma.warehouse.findFirst({ where: { warehouse_id: id, plant_id: plantId }, select: { warehouse_id: true } })) throw denied();
}

async function assertLocation(prisma: PrismaService, value: unknown, plantId: bigint): Promise<void> {
  const id = positiveId(value);
  if (id === null || !await prisma.location.findFirst({ where: { location_id: id, warehouse: { plant_id: plantId } }, select: { location_id: true } })) throw denied();
}

async function assertLot(prisma: PrismaService, value: unknown, plantId: bigint): Promise<void> {
  const id = positiveId(value);
  if (id === null || !await prisma.lot.findFirst({ where: { lot_id: id, plant_id: plantId }, select: { lot_id: true } })) throw denied();
}

/** 값이 모두 이 공장 것인지 한 번에 센다. 하나라도 모양이 틀리거나 남의 것이면 전체를 거절한다. */
async function assertAllOwned(values: unknown[], countOwned: (ids: bigint[]) => Promise<number>): Promise<void> {
  const ids = new Set<bigint>();
  for (const value of values) {
    const id = positiveId(value);
    if (id === null) throw denied();
    ids.add(id);
  }
  if (ids.size > 0 && await countOwned([...ids]) !== ids.size) throw denied();
}

async function assertCount(prisma: PrismaService, value: unknown, plantId: bigint): Promise<void> {
  const id = positiveId(value);
  if (id === null || !await prisma.inventory_count.findFirst({ where: { inventory_count_id: id, warehouse: { plant_id: plantId } }, select: { inventory_count_id: true } })) throw denied();
}

async function assertActiveWorker(prisma: PrismaService, workerNo: string | undefined, plantId: bigint): Promise<bigint> {
  const worker = workerNo && await prisma.worker.findFirst({ where: { worker_no: workerNo, plant_id: plantId, is_active: true }, select: { worker_id: true } });
  if (!worker) throw denied();
  return worker.worker_id;
}

function given(value: unknown): boolean { return value !== undefined && value !== null && value !== ''; }
function optional(check: (value: unknown) => Promise<void>, value: unknown): Promise<void> {
  return given(value) ? check(value) : Promise.resolve();
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function positiveId(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const id = BigInt(text);
  return id > 0n && id < 9223372036854775808n ? id : null;
}
function denied(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '단말 인증 범위 밖입니다.' }]);
}
