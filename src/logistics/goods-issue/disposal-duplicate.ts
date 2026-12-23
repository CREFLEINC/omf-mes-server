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

/** 「폐기 및 기타출고」 화면이 만드는 출고 유형 — 공급사 반품 같은 다른 출고는 폐기 요청이 아니다. */
const RECEIPT_DISPOSAL_ISSUE_TYPE = 'OTHER';

interface ReceiptDisposal {
  sourceDocumentTypeCode: string;
  issueTypeCode: string;
  goodsReceiptId: bigint;
  lotIds: readonly bigint[];
  /** 다시 상신하는 전표 자신은 빼고 본다. */
  exceptIssueId?: bigint;
}

const isReceiptDisposal = (issue: { sourceDocumentTypeCode: string; issueTypeCode: string }): boolean =>
  issue.sourceDocumentTypeCode === 'GOODS_RECEIPT' && issue.issueTypeCode === RECEIPT_DISPOSAL_ISSUE_TYPE;

/**
 * 같은 입고 전표·같은 LOT 의 진행 중인 폐기 요청은 하나만(omf-all-around#521) — 등록 상태이고 반려되지 않은 전표가 있으면 409.
 * 처분 판정과 달리 전기된 전표는 막지 않는다 — 남은 재고를 나눠 폐기할 수 있다.
 * ⭐ 위와 같은 이유로 입고 전표를 «먼저» 잠그고 «다음 문장»에서 본다.
 */
export async function assertNoLiveReceiptDisposal(tx: Prisma.TransactionClient, input: ReceiptDisposal): Promise<void> {
  if (!isReceiptDisposal(input)) return;
  await tx.$queryRaw`SELECT 1 FROM logistics.goods_receipt WHERE goods_receipt_id = ${input.goodsReceiptId} FOR UPDATE`;
  const rows = await tx.$queryRaw<{ goods_issue_no: string }[]>`
    SELECT gi.goods_issue_no
      FROM logistics.goods_issue gi
      LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id
     WHERE gi.source_document_type_code = 'GOODS_RECEIPT'
       AND gi.source_document_id = ${input.goodsReceiptId}
       AND gi.issue_type_code = ${RECEIPT_DISPOSAL_ISSUE_TYPE}
       AND gi.status_code = 'REGISTERED'
       AND ar.status_code IS DISTINCT FROM 'REJECTED'
       AND gi.goods_issue_id <> ${input.exceptIssueId ?? 0n}
       AND EXISTS (SELECT 1 FROM logistics.goods_issue_line gl
                    WHERE gl.goods_issue_id = gi.goods_issue_id AND gl.lot_id = ANY(${[...input.lotIds]}::bigint[]))
     ORDER BY gi.goods_issue_id
     LIMIT 1`;
  const live = rows[0];
  if (live !== undefined) {
    throw new ConflictException('user', `이미 폐기를 요청한 품목이 있습니다(${live.goods_issue_no}). 다시 조회해 확인하세요.`, {
      code: DISPOSAL_ALREADY_REQUESTED,
    });
  }
}

/** 상신 직전 검사 — 반려된 전표를 다시 상신하면 그 사이에 선 새 요청과 겹친다(omf-all-around#521). 헤더를 잠그기 «전»에 부른다. */
export async function assertNoOtherLiveDisposal(tx: Prisma.TransactionClient, goodsIssueId: bigint): Promise<void> {
  const issue = await tx.goods_issue.findUnique({
    where: { goods_issue_id: goodsIssueId },
    select: {
      issue_type_code: true,
      source_document_type_code: true,
      source_document_id: true,
      approval_request_id: true,
      goods_issue_line: { select: { lot_id: true } },
    },
  });
  if (issue === null) return;
  if (issue.source_document_type_code === 'DISPOSITION_DECISION' && issue.approval_request_id !== null) {
    const approval = await tx.approval_request.findUnique({
      where: { approval_request_id: issue.approval_request_id },
      select: { status_code: true },
    });
    // 반려된 전표는 살아 있지 않다고 세므로, 이때 걸리는 것은 «다른» 전표다.
    if (approval?.status_code === 'REJECTED') await assertNoLiveDisposal(tx, Number(issue.source_document_id));
    return;
  }
  await assertNoLiveReceiptDisposal(tx, {
    sourceDocumentTypeCode: issue.source_document_type_code,
    issueTypeCode: issue.issue_type_code,
    goodsReceiptId: issue.source_document_id,
    lotIds: issue.goods_issue_line.map((line) => line.lot_id),
    exceptIssueId: goodsIssueId,
  });
}
