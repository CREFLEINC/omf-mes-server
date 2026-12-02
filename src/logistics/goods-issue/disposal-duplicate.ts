import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { disposalRequestedSql } from '../../quality/disposition/disposition-pending';

export const DISPOSAL_ALREADY_REQUESTED = 'DISPOSAL_ALREADY_REQUESTED';

/**
 * 같은 처분 판정의 폐기 요청은 하나만(omf-all-around#375 결정 2026-12-02) — 살아 있는 폐기 요청이 있으면 409.
 * 결재가 반려된 등록 전표는 살아 있지 않다(다시 요청할 수 있다). 판단은 처분 판정 목록의 `disposalRequested` 와 같은 식이다.
 * ⭐ 판정 행을 잠그고 본다 — 두 사람이 동시에 요청해도 하나만 선다.
 */
export async function assertNoLiveDisposal(tx: Prisma.TransactionClient, dispositionDecisionId: number): Promise<void> {
  const rows = await tx.$queryRawUnsafe<{ requested: boolean }[]>(
    `SELECT ${disposalRequestedSql('d')} AS requested
       FROM quality.disposition_decision d
      WHERE d.disposition_decision_id = $1::bigint
        FOR UPDATE OF d`,
    dispositionDecisionId,
  );
  if (rows[0]?.requested === true) {
    throw new ConflictException('user', '이 판정은 이미 폐기 요청했습니다. 결재함에서 진행 상황을 확인하세요.', {
      code: DISPOSAL_ALREADY_REQUESTED,
    });
  }
}
