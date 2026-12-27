import { REFERENCE_LIMIT } from './reference-count';

/**
 * 계약 `Editability` — 「코드 필드 수정 가능 여부」. 공유계약 `B-4`.
 * ⛔ 화면이 따로 세면 화면마다 다르게 구현된다(계약이 그 이유를 적었다).
 */
export interface Editability {
  codeEditable: boolean;
  reason:
    | 'EDITABLE'
    | 'REFERENCED'
    | 'NOT_COUNTABLE'
    | 'RECEIVED_FROM_ERP'
    // 코드가 라벨로 발행돼 현장에 물리적으로 나가 있다 — 참조가 0이어도 잠근다(계약).
    | 'LABEL_ISSUED'
    | 'SYSTEM_OWNED'
    // 서버가 발행한 코드라 바꿀 수 없다 — 위치(사용자 결정 2026-10-29).
    | 'AUTO_ISSUED';
  referenceCount: number | null;
  /** `referenceCount` 까지만 세었고 실제로는 더 있다. 다 셌으면 키가 없다. */
  referenceCountCapped?: true;
}

/** 센 참조 건수를 응답 칸으로 바꾼다. */
export function referenceCountOf(counted: number): { referenceCount: number; referenceCountCapped?: true } {
  return counted > REFERENCE_LIMIT
    ? { referenceCount: REFERENCE_LIMIT, referenceCountCapped: true }
    : { referenceCount: counted };
}

/** 참조가 있으면 코드를 잠근다(공유계약 `B-4`). */
export function referenceEditability(counted: number): Editability {
  return {
    codeEditable: counted === 0,
    reason: counted === 0 ? 'EDITABLE' : 'REFERENCED',
    ...referenceCountOf(counted),
  };
}

/** 오류 문구에 쓰는 참조 건수. */
export function referenceCountText(counted: number): string {
  return counted > REFERENCE_LIMIT ? `${REFERENCE_LIMIT.toLocaleString('en-US')}건 넘게` : `${counted}건`;
}
