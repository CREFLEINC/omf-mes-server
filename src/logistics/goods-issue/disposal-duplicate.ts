import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { disposalRequestedSql } from '../../quality/disposition/disposition-pending';

export const DISPOSAL_ALREADY_REQUESTED = 'DISPOSAL_ALREADY_REQUESTED';

/**
 * 같은 처분 판정의 폐기 요청은 하나만(omf-all-around#375 결정 2026-12-02) — 살아 있는 폐기 요청이 있으면 409.
 * 결재가 반려된 등록 전표는 살아 있지 않다(다시 요청할 수 있다). 판단은 처분 판정 목록의 `disposalRequested` 와 같은 식이다.
 * ⭐ 판정 행을 «먼저» 잠그고 «다음 문장»에서 본다 — 한 문장으로 잠그고 보면 READ COMMITTED 에서 잠금을 기다린 뒤에도
 *    문장 시작 때의 스냅숏으로 EXISTS 를 재어, 앞서 커밋된 요청을 못 보고 둘 다 선다.
 */
export async function assertNoLiveDisposal(tx: Prisma.TransactionClient, dispositionDecisionId: number): Promise<void> {
  await tx.$queryRawUnsafe(
    `SELECT 1 FROM quality.disposition_decision WHERE disposition_decision_id = $1::bigint FOR UPDATE`,
    dispositionDecisionId,
  );
  const rows = await tx.$queryRawUnsafe<{ requested: boolean }[]>(
    `SELECT ${disposalRequestedSql('d')} AS requested
       FROM quality.disposition_decision d
      WHERE d.disposition_decision_id = $1::bigint`,
    dispositionDecisionId,
  );
  if (rows[0]?.requested === true) {
    throw new ConflictException('user', '이 판정은 이미 폐기 요청했습니다. 결재함에서 진행 상황을 확인하세요.', {
      code: DISPOSAL_ALREADY_REQUESTED,
    });
  }
}
