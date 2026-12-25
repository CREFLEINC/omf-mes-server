/** 하루 묶음 송신 메시지의 대상 — `erp_day_document` 한 장(사용자 결정 2026-12-25). */
export const DAY_DOCUMENT_TARGET = 'ERP_DAY_DOCUMENT';

/** 하루 묶음 한 장의 ERP 전표번호 — 생산입고에는 전표번호 칸이 없다. */
export const dayDocumentNo = (dayDocumentId: bigint): string => `DD${dayDocumentId}`;
