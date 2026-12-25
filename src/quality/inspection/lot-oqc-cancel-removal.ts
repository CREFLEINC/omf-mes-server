import { Prisma } from '@prisma/client';

import type { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import type { TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import type { InventoryPostingService } from '../../core/inventory-posting';
import { reverseLotExchangeWithin } from '../../core/lot';
import { LotOqcLabelView, issueLotOqcLabelsWithin } from './lot-oqc-labels';

type Tx = Prisma.TransactionClient;

const REMOVAL_SELECT = {
  removed_qty: true, defect_lot_id: true,
  lot: { select: { lot_id: true, lot_no: true } },
  defect_lot: { select: { lot_no: true } },
  lot_oqc_refill: { select: { refill_qty: true, source_lot: { select: { lot_id: true, lot_no: true } } }, orderBy: { lot_oqc_refill_id: 'asc' } },
} satisfies Prisma.lot_oqc_removalSelect;
type Removal = Prisma.lot_oqc_removalGetPayload<{ select: typeof REMOVAL_SELECT }>;

/** 취소할 판정이 건드린 LOT(판정한 LOT · 불량 LOT · 제품을 준 LOT)을 id 순으로 잠그고, 뺀 기록을 준다 — 빼지 않은 판정이면 null. */
export async function lockLotOqcRemovalWithin(tx: Tx, resultId: bigint): Promise<Removal | null> {
  await tx.$queryRaw`
    SELECT l.lot_id FROM trace.lot l WHERE l.lot_id IN (
      SELECT q.lot_id FROM quality.inspection_result r JOIN quality.inspection_request q ON q.inspection_request_id = r.inspection_request_id
       WHERE r.inspection_result_id = ${resultId}
      UNION SELECT m.defect_lot_id FROM quality.lot_oqc_removal m WHERE m.inspection_result_id = ${resultId}
      UNION SELECT f.source_lot_id FROM quality.lot_oqc_refill f JOIN quality.lot_oqc_removal m USING (lot_oqc_removal_id) WHERE m.inspection_result_id = ${resultId})
    ORDER BY l.lot_id FOR UPDATE`;
  return tx.lot_oqc_removal.findUnique({ where: { inspection_result_id: resultId }, select: REMOVAL_SELECT });
}

/**
 * 뺀 불량과 채운 제품을 되돌리고, 수량이 되돌아간 LOT(제품을 준 LOT · 덜 채워 줄었던 판정 LOT)의 라벨 발행 기록을 만든다.
 * ⛔ 판정을 취소로 바꾼 뒤, 판정한 LOT 의 상태를 되돌리기 전에 부른다 — 라벨 수량은 취소한 판정을 빼고 세고, 재검을 취소해
 *    불량으로 돌아간 LOT 은 라벨을 낼 수 없다.
 */
export async function undoLotOqcRemovalWithin(
  tx: Tx, deps: { posting: InventoryPostingService; issues: DocumentIssueWriteService }, removal: Removal,
  at: { resultId: bigint; at: Date; actor: TerminalWorkerAuditActor },
): Promise<LotOqcLabelView[]> {
  await reverseLotExchangeWithin(tx, deps.posting, {
    defectLotId: removal.defect_lot_id, occurredAt: at.at, sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: at.resultId,
  });
  const refills = removal.lot_oqc_refill;
  const donors = new Map(refills.map(({ source_lot: lot }) => [lot.lot_id, lot]));
  const shrunk = refills.reduce((sum, row) => sum.plus(row.refill_qty), new Prisma.Decimal(0)).lt(removal.removed_qty);
  const lots = [...donors.values(), ...(shrunk ? [removal.lot] : [])];
  return issueLotOqcLabelsWithin(tx, deps.issues, lots.map((lot) => ({ lotId: lot.lot_id, lotNo: lot.lot_no })), at.actor);
}
