import { ConflictException, ERROR_CODE } from '../../common/errors';

/** 자동 최종 마감이 안 된 이유(사용자 결정 2026-12-22) — 자재 불일치는 품목 판정으로 남음·모자람·환산 불가로 나눈다. */
export type AutoFinalizeReasonCode =
  | 'ISSUE_CANCEL_PENDING' | 'CONSUMPTION_SURPLUS' | 'CONSUMPTION_SHORTAGE' | 'UOM_UNCONVERTIBLE'
  | 'INPUT_UNCONFIRMED' | 'RETURN_NOT_RECEIVED' | 'WIP_INPUT_SHORTAGE' | 'OPEN_SESSION';

/** 표 `work_order_auto_finalize_attempt.result_code`. */
export type AutoFinalizeAttemptResult = 'BLOCKED' | 'LOCKED' | 'ERROR';

export interface AutoFinalizeAttempt {
  resultCode: AutoFinalizeAttemptResult;
  reasonCodes: AutoFinalizeReasonCode[];
  errorMessage: string | null;
}

const JUDGEMENT_REASON: Record<string, AutoFinalizeReasonCode> = {
  SURPLUS: 'CONSUMPTION_SURPLUS', SHORTAGE: 'CONSUMPTION_SHORTAGE', UOM_UNCONVERTIBLE: 'UOM_UNCONVERTIBLE',
};

/**
 * 최종 마감 막힘 → 이유 코드(막힘 순서 · 겹치면 하나). 대조 막힘(`ReconcileBlocker`)과 409 의 `meta.reasons` 가 같은 모양이라 둘 다 받는다.
 * 자재 불일치 품목 판정에는 MATCH 가 오지 않는다 — 허용량 안의 모자람은 막힘에서 이미 빠졌다.
 */
export function reasonCodesOf(blockers: readonly { code: string; items?: readonly { judgement: string }[] }[]): AutoFinalizeReasonCode[] {
  const codes = blockers.flatMap((blocker) => (blocker.code === 'CONSUMPTION_MISMATCH'
    ? (blocker.items ?? []).map((item) => JUDGEMENT_REASON[item.judgement]).filter((code) => code !== undefined)
    : [blocker.code as AutoFinalizeReasonCode]));
  return [...new Set(codes)];
}

/** 러너가 한 W/O 를 최종 마감하다 받은 예외 → 시도 결과. 막힘·열린 세션이 아니면 오류(문구 500자). */
export function attemptOfError(error: unknown): AutoFinalizeAttempt {
  if (error instanceof ConflictException && error.conflict.code === 'FINAL_CLOSE_BLOCKED') {
    const reasons = (error.conflict.meta?.reasons ?? []) as { code: string; items?: { judgement: string }[] }[];
    return { resultCode: 'BLOCKED', reasonCodes: reasonCodesOf(reasons), errorMessage: null };
  }
  if (error instanceof ConflictException && error.conflict.code === ERROR_CODE.OPEN_SESSION_EXISTS) {
    return { resultCode: 'BLOCKED', reasonCodes: ['OPEN_SESSION'], errorMessage: null };
  }
  return { resultCode: 'ERROR', reasonCodes: [], errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
}
