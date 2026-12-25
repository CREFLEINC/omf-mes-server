import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';

/** 계약 `TerminalWarehouse` — 단말에 지정된 창고 한 곳. */
export interface TerminalWarehouseView {
  warehouseId: number;
  warehouseCode: string;
  warehouseName: string;
  warehouseTypeCode: string;
}

export interface TerminalWarehouseInput {
  /** 기본 창고. */
  warehouseId?: number | null;
  /** 지정 창고 전부(기본 창고 포함). */
  warehouseIds?: number[];
}

export interface WarehouseAssignment {
  defaultId: number | null;
  extraIds: number[];
}

const WAREHOUSE = {
  select: { warehouse_id: true, warehouse_code: true, warehouse_name: true, warehouse_type_code: true },
} as const;

export const WITH_WAREHOUSES = {
  warehouse: WAREHOUSE,
  terminal_extra_warehouse: { select: { warehouse: WAREHOUSE }, orderBy: { warehouse: { warehouse_code: 'asc' } } },
} as const satisfies Prisma.terminalInclude;

type WarehouseRow = Prisma.warehouseGetPayload<typeof WAREHOUSE>;

/**
 * 지정 창고 전부 — 기본 창고가 맨 앞, 나머지는 코드 순.
 * 기본 창고를 «나머지» 표에서 다시 거르고, 기본이 비면 나머지도 보지 않는다 — 블루-그린 전환 중 옛 서버가 기본 창고만 고칠 수 있다.
 */
export function assignedWarehouses(row: {
  warehouse: WarehouseRow | null;
  terminal_extra_warehouse: { warehouse: WarehouseRow }[];
}): TerminalWarehouseView[] {
  const main = row.warehouse;
  if (main === null) return [];
  const extras = row.terminal_extra_warehouse.map((extra) => extra.warehouse);
  return [main, ...extras.filter((extra) => extra.warehouse_id !== main.warehouse_id)].map((warehouse) => ({
    warehouseId: Number(warehouse.warehouse_id),
    warehouseCode: warehouse.warehouse_code,
    warehouseName: warehouse.warehouse_name,
    warehouseTypeCode: warehouse.warehouse_type_code,
  }));
}

/** 그 창고로 지정된 단말 — 기본 창고가 아니어도 찾는다. */
export function assignedToWarehouse(warehouseId: number): Prisma.terminalWhereInput {
  return {
    OR: [
      { warehouse_id: warehouseId },
      { warehouse_id: { not: null }, terminal_extra_warehouse: { some: { warehouse_id: warehouseId } } },
    ],
  };
}

/**
 * 저장할 지정 창고. `undefined` 면 지금 값을 그대로 둔다.
 * `warehouseIds` 를 모르는 옛 화면은 `warehouseId` 만 보낸다 — 이미 지정된 창고면 기본만 바꾸고 나머지를 남겨, 저장 한 번에 지정 창고가 말없이 지워지지 않게 한다.
 */
export function warehouseAssignment(input: TerminalWarehouseInput, assigned: readonly number[]): WarehouseAssignment | undefined {
  const { warehouseId, warehouseIds } = input;
  if (warehouseIds === undefined && warehouseId === undefined) return undefined;
  const defaultId = warehouseId ?? null;
  const ids = warehouseIds ?? (defaultId !== null && assigned.includes(defaultId) ? assigned : []);
  if (warehouseIds !== undefined && (defaultId === null ? ids.length > 0 : !ids.includes(defaultId))) {
    throw one(field('warehouseId', ERROR_CODE.INVALID, '기본 창고를 지정한 창고 중에서 고르세요.'));
  }
  return { defaultId, extraIds: ids.filter((id) => id !== defaultId) };
}

/** 단말 창고는 같은 공장의 사용 중인 창고만 — 다른 공장이면 그 단말 목록이 남의 공장 일을 거른다. */
export async function assertAssignableWarehouses(
  prisma: Prisma.TransactionClient,
  plantId: number,
  input: TerminalWarehouseInput,
): Promise<void> {
  const ids = input.warehouseIds ?? (input.warehouseId == null ? [] : [input.warehouseId]);
  if (ids.length === 0) return;
  const rows = await prisma.warehouse.findMany({
    where: { warehouse_id: { in: ids }, is_active: true },
    select: { warehouse_id: true, plant_id: true },
  });
  const plants = new Map(rows.map((row) => [Number(row.warehouse_id), Number(row.plant_id)]));
  const errors = ids.flatMap((id, index): ErrorItem[] => {
    const name = input.warehouseIds === undefined ? 'warehouseId' : `warehouseIds.${index}`;
    if (!plants.has(id)) return [field(name, ERROR_CODE.INVALID, '없거나 사용 중지된 창고입니다.')];
    if (plants.get(id) !== plantId) return [field(name, ERROR_CODE.PLANT_MISMATCH, '단말 공장의 창고가 아닙니다.')];
    return [];
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

export async function saveExtraWarehouses(tx: Prisma.TransactionClient, terminalId: number, extraIds: readonly number[]): Promise<void> {
  await tx.terminal_extra_warehouse.deleteMany({ where: { terminal_id: terminalId } });
  if (extraIds.length === 0) return;
  await tx.terminal_extra_warehouse.createMany({
    data: extraIds.map((warehouseId) => ({ terminal_id: terminalId, warehouse_id: warehouseId })),
  });
}
