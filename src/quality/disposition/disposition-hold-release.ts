import { INSPECTION_HOLD_REASON, LotHoldService, Tx } from '../../core/lot';

/** 처분으로 정상이 된 LOT 의 수입검사 대기 보류 해제 사유(시드 `LOT_HOLD_RELEASE_REASON` · 장부 P-63). */
export const DISPOSITION_RELEASE_REASON = 'DISPOSITION_NORMAL';
/** 폐기·반품 처분이 수입검사 대기 보류를 닫는 사유(시드 `LOT_HOLD_RELEASE_REASON` · 마이그 20261225020000). */
export const CLOSED_RELEASE_REASON: Readonly<Record<string, string>> = { SCRAP: 'DISPOSITION_SCRAP', RETURN: 'DISPOSITION_RETURN' };

/**
 * 처분 '정상'(C19)·선별 양품분(C23)으로 정상이 된 LOT 의 «수입검사 대기» 보류를 닫는다
 * (omf-all-around#106·#108 통합 · 2026-10-16 결정 — 「불합격 → 처분 → 정상/양품이면 입고 가능」).
 *
 * ⭐ IQC 불합격은 보류를 «닫지 않는다»(C6 · W-01-01 §5-1) — 그래서 처분이 LOT 을 정상으로 올려도 보류가 열린 채
 *    남아 피킹·투입이 막혔다. 수입검사 보류만 닫는다 — 의심자재 등 다른 사유의 보류는 그 자리(W-03-02) 몫이다.
 * ⛔ 재작업(C17)은 닫지 않는다 — 검사 대기로 돌아가 재검 합격 확정이 기존 규칙으로 닫는다.
 * ⭐ 폐기(C18)·반품(C32)은 닫는다(사용자 결정 2026-12-25) — 더 기다릴 검사가 없다. 불량창고 재고가 있어도 닫는다(아래 건너뜀은 정상 처분만이다).
 * ⛔ 불량창고에 이미 재고가 있는 LOT 은 건너뛴다(#108 리뷰 M1 · 담당자 결정 (a)) — 재고 재등록(W-04-11)이 지금처럼
 *    보류를 닫으며 재고를 옮긴다. 여기서 먼저 닫으면 불량창고 재고가 «정상·보류 없음»으로 남는다. 입고 전 처분만 닫는다.
 * ⭐ 특채 적용(`CONCESSION_APPROVED` · #84 · 장부 P-79)은 이 건너뜀을 타지 않는다 — 불량창고 재고가 남은 LOT 도 보류를
 *    닫는다(담당자 결정 2026-10-20 「현행 유지」 · verify 7d8a251 과 같다).
 */
export async function releaseInspectionHoldsWithin(
  tx: Tx,
  holds: LotHoldService,
  lotIds: bigint[],
  actor: { by: bigint; at: Date },
  /** 해제 사유 — 정상 처분은 `DISPOSITION_NORMAL`, 특채 적용은 `CONCESSION_APPROVED`(#84 · 장부 P-79), 폐기·반품은 `CLOSED_RELEASE_REASON`. */
  releaseReasonCode: string = DISPOSITION_RELEASE_REASON,
): Promise<void> {
  if (lotIds.length === 0) return;
  const inDefectStock =
    releaseReasonCode !== DISPOSITION_RELEASE_REASON
      ? new Set<bigint>()
      : new Set(
          (await tx.inventory_balance.findMany({
            where: { lot_id: { in: lotIds }, on_hand_qty: { gt: 0 }, warehouse: { is_defect: true } },
            select: { lot_id: true },
          })).map((row) => row.lot_id),
        );
  const targets = lotIds.filter((lotId) => !inDefectStock.has(lotId));
  if (targets.length === 0) return;
  const locked = await holds.lockLotsWithin(tx, targets);
  for (const lotId of targets) {
    await holds.releaseWithin(
      tx,
      locked,
      { lotId, reasonCode: INSPECTION_HOLD_REASON },
      { releaseReasonCode },
      actor,
    );
  }
}
