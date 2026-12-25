import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { voidExchangedLotWithin } from '../../core/lot';
import { RESULT_CANCELLED } from './inspection-rules';
import { defectReasonsWithin } from './iqc-nonconformance';

type Tx = Prisma.TransactionClient;

export const DEFECT_POOL_TITLE = 'OQC 합격 LOT 에서 뺀 불량 — 생산 창고 OQC';

/** 취소하지 않은 판정이 뺀 기록 — 불량 LOT 에 지금 모인 수량은 이 줄들의 합이다. */
export const LIVE_REMOVAL = { inspection_result: { status_code: { not: RESULT_CANCELLED } } } satisfies Prisma.lot_oqc_removalWhereInput;

export interface DefectPoolRemainder {
  cancelledNonconformanceNo: string | null;
  /** 비어서 폐번한 불량 LOT. */
  voidedLot: { lotId: number; lotNo: string } | null;
  /** 다른 판정이 뺀 불량이 남은 불량 LOT. */
  remainingDefectLot: { lotId: number; lotNo: string; totalQty: number } | null;
}

const poolNonconformance = (defectLotId: bigint) => ({
  status_code: { not: 'CANCELLED' }, nonconformance_lot: { some: { lot_id: defectLotId } },
}) satisfies Prisma.nonconformanceWhereInput;

/**
 * 모은 불량 LOT 의 수량과 부적합(수량 · 설명 · 이어진 검사)을 뺀 기록에 맞춘다. 모인 수량과 부적합 번호를 준다 — 수량이 0 이면 고치지 않는다.
 * 부적합의 `version_no` 를 올려, 처분 화면을 먼저 연 사람이 늘거나 준 수량을 모르고 저장하지 못하게 한다.
 * ⛔ 부적합 → 불량 LOT 순으로 잠근 뒤에 부른다(처분 저장과 같은 순서).
 */
export async function syncDefectPoolWithin(tx: Tx, defectLotId: bigint, at: Date): Promise<{ totalQty: Prisma.Decimal; nonconformanceNo: string }> {
  const removals = await tx.lot_oqc_removal.findMany({
    where: { defect_lot_id: defectLotId, ...LIVE_REMOVAL }, orderBy: { lot_oqc_removal_id: 'asc' },
    select: { removed_qty: true, inspection_result: { select: { inspection_result_id: true, inspection_request_id: true } } },
  });
  const totalQty = removals.reduce((sum, row) => sum.plus(row.removed_qty), new Prisma.Decimal(0));
  const nc = await tx.nonconformance.findFirstOrThrow({
    where: poolNonconformance(defectLotId), select: { nonconformance_id: true, nonconformance_no: true, inspection_result_id: true },
  });
  const made = { totalQty, nonconformanceNo: nc.nonconformance_no };
  if (removals.length === 0) return made;
  const results = removals.map((row) => row.inspection_result);
  // 부적합을 연 판정이 취소됐으면 남은 첫 판정에 잇는다.
  const owner = results.find((row) => row.inspection_result_id === nc.inspection_result_id) ?? results[0];
  const reasons = new Set(await defectReasonsWithin(tx, results.map((row) => row.inspection_result_id)));
  await tx.lot.update({ where: { lot_id: defectLotId }, data: { initial_qty: totalQty, updated_at: at, version_no: { increment: 1 } } });
  await tx.nonconformance_lot.updateMany({ where: { nonconformance_id: nc.nonconformance_id, lot_id: defectLotId }, data: { affected_qty: totalQty } });
  await tx.nonconformance.update({
    where: { nonconformance_id: nc.nonconformance_id },
    data: { ...owner, description: [DEFECT_POOL_TITLE, [...reasons].join(' / ')].filter((part) => part !== '').join(' — '), updated_at: at, version_no: { increment: 1 } },
  });
  return made;
}

/**
 * 취소한 판정이 뺀 불량을 모은 불량 LOT 에서 던다. 남은 것이 없으면 LOT 을 폐번하고 부적합을 취소한다.
 * ⛔ 판정을 취소로 바꾸고 재고를 되돌린(`reverseLotExchangeWithin`) «뒤»에 부른다.
 */
export async function shrinkDefectPoolWithin(
  tx: Tx, states: DocumentStateService, pool: { defectLotId: bigint; lotNo: string },
  at: { occurredAt: Date; sourceDocumentTypeCode: string; sourceDocumentId: bigint },
): Promise<DefectPoolRemainder> {
  const lot = { lotId: Number(pool.defectLotId), lotNo: pool.lotNo };
  const { totalQty } = await syncDefectPoolWithin(tx, pool.defectLotId, at.occurredAt);
  if (totalQty.greaterThan(0)) return { cancelledNonconformanceNo: null, voidedLot: null, remainingDefectLot: { ...lot, totalQty: totalQty.toNumber() } };
  await voidExchangedLotWithin(tx, { defectLotId: pool.defectLotId, ...at });
  return {
    cancelledNonconformanceNo: await cancelLotOqcNonconformanceWithin(tx, states, poolNonconformance(pool.defectLotId), at.occurredAt),
    voidedLot: lot, remainingDefectLot: null,
  };
}

/** 판정이 세운 부적합을 닫는다. 없으면 null. */
export async function cancelLotOqcNonconformanceWithin(
  tx: Tx, states: DocumentStateService, where: Prisma.nonconformanceWhereInput, at: Date,
): Promise<string | null> {
  const made = await tx.nonconformance.findFirst({ where, select: { nonconformance_id: true, nonconformance_no: true, status_code: true } });
  if (made === null) return null;
  await tx.nonconformance.update({
    where: { nonconformance_id: made.nonconformance_id },
    data: {
      status_code: states.assertTransition('quality.nonconformance.status_code', 'lot-oqc-cancelled', made.status_code).to,
      closed_at: at, updated_at: at, version_no: { increment: 1 },
    },
  });
  return made.nonconformance_no;
}
