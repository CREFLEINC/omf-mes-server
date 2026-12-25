import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

const REMOVAL_SELECT = { defect_lot_id: true, defect_lot: { select: { lot_no: true } } } satisfies Prisma.lot_oqc_removalSelect;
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
