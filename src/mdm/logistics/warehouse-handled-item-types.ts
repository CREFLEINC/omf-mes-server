import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';

const FIELD = 'handledItemTypeCodes';
/** 재공에서 투입 스캔으로 받는 유형 — 생산 창고 출고 요청에 담지 않아 창고를 정할 일이 없다. */
export const IN_PROCESS_ITEM_TYPES = ['SEMI_FINISHED', 'FINISHED'];

/**
 * 생산창고의 「담는 자재 유형」(사용자 결정 2026-12-26) — 저장할 값을 정하고 규칙을 본다.
 * `sent` 가 undefined 면 수정에서 지금 값을 둔다. 생산창고가 아니게 되면 비운다.
 */
export async function handledItemTypesToSave(
  db: Pick<Prisma.TransactionClient, 'warehouse' | 'code_value'>,
  input: { typeCode: string; plantId: bigint; selfId: bigint | null; sent: string[] | undefined; current: string[] },
): Promise<string[]> {
  if (input.typeCode !== PRODUCTION_WAREHOUSE) {
    if ((input.sent ?? []).length === 0) return [];
    throw invalid('담는 자재 유형은 생산창고에만 둡니다.');
  }
  const codes = input.sent ?? input.current;
  if (codes.length === 0) return codes;
  const known = await db.code_value.findMany({
    where: { code: { in: codes, notIn: IN_PROCESS_ITEM_TYPES }, is_active: true, code_group: { group_code: 'ITEM_TYPE' } },
    select: { code: true },
  });
  if (input.sent !== undefined && known.length < codes.length) throw invalid('반제품 · 제품이 아닌, 사용 중인 품목 유형만 고를 수 있습니다.');
  // 사용 중지한 창고도 본다 — 다시 켰을 때 한 유형이 두 창고에 걸리지 않게.
  const other = await db.warehouse.findFirst({
    where: {
      plant_id: input.plantId, handled_item_type_codes: { hasSome: codes },
      ...(input.selfId === null ? {} : { warehouse_id: { not: input.selfId } }),
    },
    select: { warehouse_code: true },
  });
  if (other !== null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [{
      scope: 'field', field: FIELD, code: ERROR_CODE.UNIQUE_VIOLATION, uniqueScope: ['plantId', FIELD],
      message: `이 자재 유형은 이미 생산창고 ${other.warehouse_code} 가 담습니다.`,
    }]);
  }
  return codes;
}

function invalid(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [field(FIELD, ERROR_CODE.INVALID, message)]);
}
