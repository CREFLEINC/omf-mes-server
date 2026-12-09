import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';

const MATERIAL_WAREHOUSE = 'MATERIAL';
const FIELD = 'replenishSourceWarehouseId';

/**
 * 생산창고의 「채워 주는 자재 창고」(사용자 결정 2026-12-09) — 저장할 값을 정하고 규칙을 본다.
 * `sent` 가 undefined 면 수정에서 지금 값을 둔다. 생산창고가 아니게 되면 비운다 — 짝은 생산창고에만 뜻이 있다.
 */
export async function replenishSourceToSave(
  db: Pick<Prisma.TransactionClient, 'warehouse'>,
  input: { typeCode: string; plantId: bigint; selfId: bigint | null; sent: number | null | undefined; current: bigint | null },
): Promise<bigint | null> {
  const value = input.sent === undefined ? input.current : input.sent === null ? null : BigInt(input.sent);
  if (value === null) return null;
  if (input.typeCode !== PRODUCTION_WAREHOUSE) {
    if (input.sent === undefined) return null;
    throw invalid('채워 주는 자재 창고는 생산창고에만 둡니다.');
  }
  // 이미 저장된 짝을 그대로 두는 수정은 다시 막지 않는다 — 자재 창고를 나중에 사용 중지해도 생산창고 수정이 막히지 않게.
  if (input.sent === undefined || value === input.current) return value;
  const source = await db.warehouse.findUnique({
    where: { warehouse_id: value },
    select: { plant_id: true, warehouse_type_code: true, is_active: true, is_defect: true },
  });
  const message =
    source === null || source.plant_id !== input.plantId
      ? '같은 공장의 창고여야 합니다.'
      : source.warehouse_type_code !== MATERIAL_WAREHOUSE || source.is_defect
        ? '자재창고(불량창고 아님)만 고를 수 있습니다.'
        : !source.is_active
          ? '사용 중지된 창고입니다.'
          : null;
  if (message !== null) throw invalid(message);
  const other = await db.warehouse.findFirst({
    where: {
      replenish_source_warehouse_id: value,
      ...(input.selfId === null ? {} : { warehouse_id: { not: input.selfId } }),
    },
    select: { warehouse_code: true },
  });
  if (other !== null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [{
      scope: 'field', field: FIELD, code: ERROR_CODE.UNIQUE_VIOLATION, uniqueScope: [FIELD],
      message: `이 자재 창고는 이미 생산창고 ${other.warehouse_code} 를 채웁니다.`,
    }]);
  }
  return value;
}

function invalid(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [field(FIELD, ERROR_CODE.INVALID, message)]);
}
