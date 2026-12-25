import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { lotWithSplitDescendants } from '../../core/lot';
import { LIVE_REMOVAL } from '../inspection/lot-oqc-defect-pool';

/** 불량 LOT 에 불량을 보탠 OQC 판정 — 취소한 판정은 없다. */
export const REMOVED_INTO_LOT = {
  where: LIVE_REMOVAL, orderBy: { lot_oqc_removal_id: 'asc' },
  select: {
    inspection_result_id: true, removed_qty: true, lot: { select: { lot_id: true, lot_no: true } },
    inspection_result: {
      select: {
        inspected_at: true,
        defect_record: {
          orderBy: { defect_record_id: 'asc' },
          select: {
            defect_code_id: true, defect_qty: true, defect_description: true,
            defect_code: { select: { defect_code: true, defect_name: true, name_ko: true, name_vi: true } },
          },
        },
      },
    },
  },
} satisfies Prisma.lot$lot_oqc_removal_defectArgs;

type Removed = Prisma.lot_oqc_removalGetPayload<{ select: (typeof REMOVED_INTO_LOT)['select'] }>;

/** 계약 `NonconformanceRemovedFrom`. */
export interface RemovedFromView {
  inspectionResultId: number;
  lotId: number;
  lotNo: string;
  qty: number;
  inspectedAt: string;
  defects: {
    defectCodeId: number; defectCode: string; defectName: string; nameKo?: string; nameVi?: string; defectQty: number; defectDescription?: string;
  }[];
}

/**
 * 어느 LOT 의 어느 판정이 몇 개를 뺐는지(사용자 결정 2026-12-26). 부적합은 뺀 판정 가운데 하나에 이어져 있다(`syncDefectPoolWithin`) —
 * 그렇지 않으면 재작업한 불량 LOT 을 다시 판정해 생긴 부적합이라 비운다.
 */
export function removedFromView(inspectionResultId: bigint | null, removals: readonly Removed[]): RemovedFromView[] {
  if (!removals.some((row) => row.inspection_result_id === inspectionResultId)) return [];
  return removals.map((row) => ({
    inspectionResultId: Number(row.inspection_result_id), lotId: Number(row.lot.lot_id), lotNo: row.lot.lot_no, qty: row.removed_qty.toNumber(),
    inspectedAt: row.inspection_result.inspected_at.toISOString(),
    defects: row.inspection_result.defect_record.map((defect) => omitEmpty({
      defectCodeId: Number(defect.defect_code_id), defectCode: defect.defect_code.defect_code, defectName: defect.defect_code.defect_name,
      nameKo: defect.defect_code.name_ko ?? undefined, nameVi: defect.defect_code.name_vi ?? undefined,
      defectQty: Number(defect.defect_qty), defectDescription: defect.defect_description ?? undefined,
    })),
  }));
}

/**
 * 검사 건으로 부적합 찾기 — 부적합이 가리키는 검사 건은 하나지만, 모은 불량 LOT 은 보탠 LOT 어느 것의 검사 건으로도 찾는다(사용자 결정 2026-12-26).
 * 재작업에서 다시 나눈 불량의 부적합은 처음 검사 건을 물려받으므로, 불량 LOT 의 자손까지 본다.
 */
export async function inspectionRequestWhere(
  db: Pick<Prisma.TransactionClient, '$queryRaw' | 'lot_oqc_removal'>, inspectionRequestId: bigint,
): Promise<Prisma.nonconformanceWhereInput> {
  const own: Prisma.nonconformanceWhereInput = { inspection_request_id: inspectionRequestId };
  const pools = await db.lot_oqc_removal.findMany({
    where: { inspection_result: { ...LIVE_REMOVAL.inspection_result, inspection_request_id: inspectionRequestId } }, select: { defect_lot_id: true },
  });
  if (pools.length === 0) return own;
  const poolIds = pools.map((row) => row.defect_lot_id);
  const [family, shared] = await Promise.all([
    lotWithSplitDescendants(db, poolIds),
    db.lot_oqc_removal.findMany({
      where: { defect_lot_id: { in: poolIds }, ...LIVE_REMOVAL }, select: { inspection_result: { select: { inspection_request_id: true } } },
    }),
  ]);
  return { OR: [own, {
    inspection_request_id: { in: shared.map((row) => row.inspection_result.inspection_request_id) },
    nonconformance_lot: { some: { lot_id: { in: family } } },
  }] };
}
