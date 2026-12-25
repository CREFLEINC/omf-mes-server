import { Prisma } from '@prisma/client';

import { LIVE_REMOVAL } from './lot-oqc-defect-pool';
import { LotOqcRefillView, refillViews } from './lot-oqc-refill';

/** 판정 하나가 뺀 불량과 채운 제품 — 검사 실적과 스캔 조회가 같은 모양으로 낸다. */
export const LOT_OQC_REMOVAL_SELECT = {
  removed_qty: true,
  defect_lot: { select: { lot_id: true, lot_no: true, lot_oqc_removal_defect: { where: LIVE_REMOVAL, select: { removed_qty: true } } } },
  lot_oqc_refill: { select: { refill_qty: true, source_location_id: true, source_lot: { select: { lot_id: true, lot_no: true } } }, orderBy: { lot_oqc_refill_id: 'asc' } },
} satisfies Prisma.lot_oqc_removalSelect;

export interface LotOqcRemovalView {
  /** 빼지 않았으면 0. */
  removedQty: number;
  /** `qty` 는 이 판정이 뺀 수량, `totalQty` 는 그 LOT 에 모인 수량이다. */
  defectLot: { lotId: number; lotNo: string; qty: number; totalQty: number } | null;
  refills: LotOqcRefillView[];
}

export function lotOqcRemovalView(row: Prisma.lot_oqc_removalGetPayload<{ select: typeof LOT_OQC_REMOVAL_SELECT }> | null): LotOqcRemovalView {
  if (row === null) return { removedQty: 0, defectLot: null, refills: [] };
  const removedQty = row.removed_qty.toNumber();
  const total = row.defect_lot.lot_oqc_removal_defect.reduce((sum, one) => sum.plus(one.removed_qty), new Prisma.Decimal(0));
  return {
    removedQty, defectLot: { lotId: Number(row.defect_lot.lot_id), lotNo: row.defect_lot.lot_no, qty: removedQty, totalQty: total.toNumber() },
    refills: refillViews(row.lot_oqc_refill.map((refill) => ({
      lotId: refill.source_lot.lot_id, lotNo: refill.source_lot.lot_no, locationId: refill.source_location_id, qty: refill.refill_qty,
    }))),
  };
}

/** 계약 `LotOqcGiven`. */
export interface LotOqcGivenView {
  lotId: number;
  lotNo: string;
  qty: number;
}

/** 이 판정 «뒤에» 판정한 LOT 의 제품을 받은 LOT — 하나라도 있으면 판정 취소가 REFILL_GIVEN 으로 막힌다(`lotOqcCancelBlocked` 와 같은 조건). */
export async function lotOqcGivenTo(db: Pick<Prisma.TransactionClient, '$queryRaw'>, inspectionResultId: bigint): Promise<LotOqcGivenView[]> {
  const rows = await db.$queryRaw<{ lot_id: bigint; lot_no: string; qty: Prisma.Decimal }[]>`
    SELECT l.lot_id, l.lot_no, SUM(f.refill_qty) AS qty
      FROM quality.inspection_result r
      JOIN quality.inspection_request q ON q.inspection_request_id = r.inspection_request_id
      JOIN quality.lot_oqc_refill f ON f.source_lot_id = q.lot_id
      JOIN quality.lot_oqc_removal m ON m.lot_oqc_removal_id = f.lot_oqc_removal_id
      JOIN quality.inspection_result g ON g.inspection_result_id = m.inspection_result_id AND g.status_code <> 'CANCELLED' AND g.created_at > r.created_at
      JOIN trace.lot l ON l.lot_id = m.lot_id
     WHERE r.inspection_result_id = ${inspectionResultId}
     GROUP BY l.lot_id ORDER BY l.lot_no`;
  return rows.map((row) => ({ lotId: Number(row.lot_id), lotNo: row.lot_no, qty: Number(row.qty) }));
}
