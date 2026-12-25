import { Prisma } from '@prisma/client';

import type { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import { productionLotLabelQty } from '../../app/document-issue/production-lot-label-qty';
import type { TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { productionRootOf } from '../../core/lot';
import { producedAtOf } from './lot-oqc-refill-facts';

/** 서버가 붙이는 재발행 사유 — 수량이 준 LOT 의 라벨을 다시 뽑는다(제품 분리와 같다). */
const REISSUE_REASON = 'LOT_SPLIT';

/** 계약 `LotOqcLabel`. */
export interface LotOqcLabelView {
  lotId: number;
  lotNo: string;
  producedAt: string | null;
  qty: number;
  documentIssueLogId: number;
  issueSeq: number;
}

/** 다시 뽑을 생산 LOT 라벨의 발행 기록을 `lots` 순서대로 만든다 — 인쇄는 단말이 한다. 재고와 채운 기록을 쓴 뒤에 부른다(라벨 수량이 읽는다). */
export async function issueLotOqcLabelsWithin(
  tx: Prisma.TransactionClient, issues: DocumentIssueWriteService, lots: readonly { lotId: bigint; lotNo: string }[], actor: TerminalWorkerAuditActor,
): Promise<LotOqcLabelView[]> {
  if (lots.length === 0) return [];
  const ids = lots.map((lot) => lot.lotId);
  const { items } = await issues.issueWithin(tx, {
    documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: ids.map((id) => ({ targetTypeCode: 'LOT', targetId: Number(id) })), reissueReasonCode: REISSUE_REASON,
  }, {
    key: actor.correlationId, fingerprint: actor.correlationId, successStatus: 200, workerNo: actor.workerNo, terminalId: actor.terminalId, terminalAudit: actor,
  }, { systemReissueReason: REISSUE_REASON });
  const [qty, roots] = await Promise.all([productionLotLabelQty(tx, ids), productionRootOf(tx, ids)]);
  const producedAt = await producedAtOf(tx, [...roots.values()].flatMap((root) => root?.rootLotId ?? []));
  return lots.map(({ lotId, lotNo }, index) => {
    const root = roots.get(lotId);
    return {
      lotId: Number(lotId), lotNo, producedAt: root == null ? null : producedAt.get(root.rootLotId)?.toISOString() ?? null,
      qty: Number(qty.get(lotId) ?? 0), documentIssueLogId: items[index].documentIssueLogId, issueSeq: items[index].issueSeq,
    };
  });
}
