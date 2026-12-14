import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { POSTED } from './stock-direct-registration-rules';

/**
 * [작업지시 연결] 대상 ERP W/O(omf-all-around#383) — `linkProductionOrder` 의 검사를 조회 조건으로 옮긴 것이다.
 * ⛔ 한쪽을 고치면 다른 쪽도 고친다 — 후보에 뜬 W/O 가 연결에서 400 이 나거나, 연결되는 W/O 가 후보에 안 뜬다.
 */
export function productionOrderLinkWhere(row: { plant_id: bigint; item_id: bigint; uom_id: bigint }): Prisma.production_orderWhereInput {
  return {
    erp_order_no: { not: null },
    plant_id: row.plant_id, item_id: row.item_id, uom_id: row.uom_id,
    status_code: { not: 'CANCELLED' },
    erp_operation_no: { not: null },
    AND: [{ erp_operation_no: { not: '' } }],
  };
}

/**
 * 등록 하나의 연결 후보(클라이언트 성능 점검 S-4) — 화면이 그 품목 오더를 쪽 끝까지 받아 거르지 않게 한다.
 * 연결할 수 없는 등록(생산 아님 · 반영 전 · 이미 연결)이면 빈 목록이다. 없는 등록은 404.
 */
export async function productionOrderLinkCandidates(
  prisma: Prisma.TransactionClient,
  stockDirectRegistrationId: number,
): Promise<Prisma.production_orderWhereInput> {
  const row = await prisma.stock_direct_registration.findUnique({
    where: { stock_direct_registration_id: BigInt(stockDirectRegistrationId) },
    select: { plant_id: true, item_id: true, uom_id: true, lot_type_code: true, status_code: true, linked_at: true },
  });
  if (row === null) {
    throw new ContractException(HttpStatus.NOT_FOUND, [
      field('stockDirectRegistrationLinkFor', ERROR_CODE.INVALID, '재고 직접 등록을 찾을 수 없습니다.'),
    ]);
  }
  if (row.lot_type_code !== 'PRODUCTION' || row.status_code !== POSTED || row.linked_at !== null) {
    return { production_order_id: { in: [] } };
  }
  return productionOrderLinkWhere(row);
}
