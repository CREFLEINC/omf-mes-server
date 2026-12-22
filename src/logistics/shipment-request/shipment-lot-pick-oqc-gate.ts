import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { OQC, SHIPMENT_REQUEST_TARGET, preAcceptedLots } from '../../quality/inspection/oqc-lot-result';

/**
 * OQC 를 하지 않은 LOT 은 피킹하지 않는다(omf-all-around#518 · 사용자 결정 2026-12-22).
 * 그 지시서·품목에 살아 있는 헤더 OQC 의뢰가 있으면 막지 않는다 — 피킹한 뒤 출하 OQC 로 검사하거나(REQUESTED 등) 생략(SKIPPED)이다.
 * 의뢰가 없으면(생산 LOT OQC 를 받는 품목 · `item_oqc_setting`) 피킹한 뒤에는 판정할 길이 없어 마지막 LOT 판정이 합격이어야 한다.
 * LOT 을 잠그지 않는다 — 같은 순간의 불합격은 출하 완료 관문이 같은 판정으로 다시 막는다.
 */
export async function assertLotOqcBeforePick(
  tx: Prisma.TransactionClient,
  line: { shipment_request_id: bigint; item_id: bigint; shipping_inspection_required: boolean },
  lotId: bigint,
): Promise<void> {
  if (!line.shipping_inspection_required) return;
  const request = await tx.inspection_request.findFirst({
    where: {
      inspection_type_code: OQC, target_type_code: SHIPMENT_REQUEST_TARGET, lot_id: null,
      target_id: line.shipment_request_id, item_id: line.item_id, status_code: { not: 'CANCELLED' },
    },
    select: { inspection_request_id: true },
  });
  if (request !== null || (await preAcceptedLots(tx, [lotId])).has(lotId)) return;
  throw new ConflictException('user', 'OQC 합격 전인 LOT 은 피킹할 수 없습니다. OQC 판정을 먼저 하세요.', { code: 'LOT_OQC_NOT_PASSED' });
}
