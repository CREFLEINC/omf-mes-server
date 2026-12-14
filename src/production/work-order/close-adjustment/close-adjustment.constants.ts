/** 소모 조정 기록의 원천 문서 유형(시드 원천 문서 목록 · 마이그 20261201090000) — 채움 원장·단말 감사가 이 기록을 가리킨다. */
export const CLOSE_ADJUSTMENT_DOCUMENT = 'WORK_ORDER_CLOSE_ADJUSTMENT';

/**
 * 채움 차감 원장의 거래 유형(피처 020 R-7). 거래 유형 목록 표가 없어(omf-mes#213 미확정) 상수다 — 019 `MATERIAL_RETURN` 선례.
 * 역전기는 기존 `-R` 규칙을 탄다.
 */
export const CLOSE_FILL_TRANSACTION = 'CLOSE_FILL';

/** 남은 생산 LOT 되돌림 원장의 거래 유형 — 재공으로 돌아오는 줄(to 만). 원천은 그 조정 기록이다. */
export const CLOSE_LOT_RETURN_TRANSACTION = 'CLOSE_PRODUCTION_LOT_RETURN';

/** 폐기 사유 코드 그룹(마이그 20261212100000) — POP 폐기는 이 코드로 사유를 고른다(사용자 결정 2026-12-12). */
export const SCRAP_REASON_GROUP = 'SCRAP_REASON';

/** 관리웹 최종 마감 권한 — 폐기·채움·투입 확인 등록·취소(FR-026). */
export const FINAL_PERMISSION = 'W-02-05-FINAL';
