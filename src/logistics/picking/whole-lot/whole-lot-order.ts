import { Prisma } from '@prisma/client';

import { ConflictException } from '../../../common/errors';

/**
 * 통째 지시서(피처 021) — 원천 출고 요청이 `whole_lot` 인 피킹 지시. 생산 창고 W/O 출고는 LOT 통째·지시서 한 번 완료라
 * 줄 피킹(`:pick`)·화면이 만든 출고(`POST /logistics/goods-issues`)를 쓰지 않는다(plan D-2·D-3).
 */
export async function isWholeLotOrder(db: Prisma.TransactionClient, pickingOrderId: bigint): Promise<boolean> {
  const rows = await db.$queryRaw<{ whole_lot: boolean }[]>`
    SELECT mir.whole_lot FROM logistics.picking_order po
      JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = po.source_document_id
     WHERE po.picking_order_id = ${pickingOrderId} AND po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'`;
  return rows[0]?.whole_lot === true;
}

/** 409 — 재로드로 풀리지 않는 상태 거절. 봉투는 계약 `ConflictResponse` + `code`. */
export function stateLocked(message: string): ConflictException {
  return new ConflictException('user', message, { code: 'STATE_LOCKED' });
}

/** 통째 지시서 목록 조건 — 피킹 줄이 가리키는 요청 줄의 `whole_lot`(헤더와 같은 값). 통째 지시서는 줄이 늘 있다. */
export function wholeLotOrderWhere(wholeLot: boolean): Prisma.picking_orderWhereInput {
  const some: Prisma.picking_orderWhereInput = { picking_line: { some: { material_issue_request_line: { whole_lot: true } } } };
  return wholeLot ? some : { NOT: some };
}
