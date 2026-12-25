import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

const REMOVAL_SELECT = { defect_lot_id: true, defect_lot: { select: { lot_no: true } } } satisfies Prisma.lot_oqc_removalSelect;
type Removal = Prisma.lot_oqc_removalGetPayload<{ select: typeof REMOVAL_SELECT }>;

/**
 * 취소할 판정이 건드린 것을 잠그고, 뺀 기록을 준다 — 빼지 않은 판정이면 null.
 * 순서는 판정한 LOT · 제품을 준 LOT(id 순) → 불량 LOT 의 부적합 → 불량 LOT 이다. 처분 저장이 부적합을 먼저 잠그고 불량 LOT 을 옮겨, 거꾸로 잠그면 서로 기다린다.
 */
export async function lockLotOqcRemovalWithin(tx: Tx, resultId: bigint): Promise<Removal | null> {
  await tx.$queryRaw`
    SELECT l.lot_id FROM trace.lot l WHERE l.lot_id IN (
      SELECT q.lot_id FROM quality.inspection_result r JOIN quality.inspection_request q ON q.inspection_request_id = r.inspection_request_id
       WHERE r.inspection_result_id = ${resultId}
      UNION SELECT f.source_lot_id FROM quality.lot_oqc_refill f JOIN quality.lot_oqc_removal m USING (lot_oqc_removal_id) WHERE m.inspection_result_id = ${resultId})
    ORDER BY l.lot_id FOR UPDATE`;
  const removal = await tx.lot_oqc_removal.findUnique({ where: { inspection_result_id: resultId }, select: REMOVAL_SELECT });
  if (removal !== null) await lockDefectPoolWithin(tx, removal.defect_lot_id);
  return removal;
}

/** 모은 불량 LOT 과 그 부적합을 잠근다 — 처분 저장과 같은 순서(부적합 → LOT)다. */
export async function lockDefectPoolWithin(tx: Tx, defectLotId: bigint): Promise<void> {
  await tx.$queryRaw`
    SELECT nc.nonconformance_id FROM quality.nonconformance nc
     WHERE nc.nonconformance_id IN (SELECT nl.nonconformance_id FROM quality.nonconformance_lot nl WHERE nl.lot_id = ${defectLotId})
     ORDER BY nc.nonconformance_id FOR UPDATE`;
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${defectLotId} FOR UPDATE`;
}
