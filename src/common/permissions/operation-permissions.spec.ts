import { ContractRegistry } from '../contract';
import { DERIVED_PERMISSIONS } from './derived-permissions';
import { MANUAL_PERMISSIONS } from './manual-permissions';
import { LOGIN_ONLY_OPERATIONS, OPERATION_PERMISSIONS } from './operation-permissions';
import { PERMISSION_CODES } from './permissions';

describe('오퍼레이션 권한 매핑', () => {
  const registry = ContractRegistry.load();
  const entries = Object.entries(OPERATION_PERMISSIONS);

  it('⭐ 모든 오퍼레이션이 계약에 실재한다', () => {
    expect(entries.filter(([key]) => !registry.has(key)).map(([key]) => key)).toEqual([]);
  });

  it('⭐ 모든 권한 코드가 117 목록 안에 있다 — 없는 코드는 아무 효과가 없다', () => {
    const unknown = entries.flatMap(([key, permissions]) =>
      permissions.filter((code) => !PERMISSION_CODES.has(code)).map((code) => `${key} → ${code}`),
    );

    expect(unknown).toEqual([]);
  });

  it('빈 권한 목록이 없다 — 빈 배열은 「아무도 못 한다」가 되어 조용히 잠근다', () => {
    expect(entries.filter(([, permissions]) => permissions.length === 0)).toEqual([]);
  });

  it('⛔ 수동표가 도출표의 권한을 되풀이하지 않는다 — 도출이 이미 답을 준 자리다', () => {
    // 같은 «키»를 적는 것은 막지 않는다. 도출표는 요구서 §3 의 화면 «액션»만 담아
    // 「그 목록을 소유한 화면」이 빠지는 자리가 있다(`GET /app/users` 의 `W-CO-02`).
    // 막아야 하는 것은 같은 키에 같은 «권한»을 다시 적는 것 — 그건 순수한 중복이다.
    const repeated = Object.entries(MANUAL_PERMISSIONS).flatMap(([key, permissions]) =>
      permissions.filter((code) => (DERIVED_PERMISSIONS[key] ?? []).includes(code)),
    );

    expect(repeated).toEqual([]);
  });

  it('⭐ 두 표가 합집합으로 겹친다 — 덮어쓰기면 도출된 화면이 조용히 빠진다', () => {
    const shared = Object.keys(MANUAL_PERMISSIONS).filter((key) => key in DERIVED_PERMISSIONS);

    // 겹치는 키가 하나도 없으면 아래 루프가 아무것도 검사하지 않는다 — 헛통과를 막는다.
    expect(shared.length).toBeGreaterThan(0);
    for (const key of shared) {
      expect(OPERATION_PERMISSIONS[key]).toEqual(
        expect.arrayContaining([...DERIVED_PERMISSIONS[key], ...MANUAL_PERMISSIONS[key]]),
      );
    }
  });

  it('⛔ 로그인 전용 자리는 계약에 실재하고 권한표에 없다 — 있으면 다시 권한을 본다(omf-all-around#229)', () => {
    expect([...LOGIN_ONLY_OPERATIONS].filter((key) => !registry.has(key))).toEqual([]);
    expect([...LOGIN_ONLY_OPERATIONS].filter((key) => key in OPERATION_PERMISSIONS)).toEqual([]);
  });

  it('⭐ 계약이 403 을 선언한 자리가 «전건» 등록됐다 — 게이트가 완성됐다', () => {
    const declares403 = registry.keys().filter((key) => {
      const responses = (registry.get(key)?.operation as { responses?: Record<string, unknown> })
        .responses;
      return responses !== undefined && '403' in responses;
    });
    const missing = declares403.filter((key) => !(key in OPERATION_PERMISSIONS) && !LOGIN_ONLY_OPERATIONS.has(key));

    // 253 → 250(a6a87e1) — 403 을 선언하던 물류 취소 6건이 다형 2건으로, 실적 정정 승인
    // 상신 1건이 늘어 합이 셋 줄었다.
    // FR-005 이행 공장 지정 PUT의 403 선언 1건 추가.
    // SHIP-UNIT-01 출하 단위 6건(장부 P-24) — 전부 `P-04-05` 소유다: 257.
    // 테스트용 ERP W/O 등록 1건(장부 P-30) — `W-02-01` 소유다: 258.
    // 재작업 W/O 발행 1건(장부 P-33) — `W-03-10` 소유다: 259.
    // 계정-작업자 연결 치환 1건(장부 P-38) — `W-CO-02` 소유다: 260.
    // 불량 기록 등록 1건(장부 P-42) — `W-01-01` 소유다: 262.
    // 품목 설비·금형 매핑 등록·수정 2건(장부 P-61) — `W-06-05` 소유다: 264.
    // ERP W/O 자동 계획 재시도 1건(장부 P-67) — `W-02-01`·`W-02-02` 소유다: 265.
    // 특채 요청·적용 2건(장부 P-79) — `W-03-10` 소유다: 267.
    // OQC 생략 요청·실행 2건(#119 · 장부 P-83) — `W-04-03` 소유다: 269.
    // 품목 검사 수준 지정·수동 변경 2건(#64 · 장부 P-87) — `W-06-02` 소유다(W-03-12 를 합침 · #357): 271.
    // 부서×이벤트 알림 설정 4건(#160 · 장부 P-92) — `W-CO-11` 소유다: 275.
    // Zalo 연결 2건(#160 · 장부 P-96) — `W-CO-12` 소유다: 277.
    // 발송 이력 2건(#160 · 장부 P-98) — `W-CO-13` 소유다: 279.
    // 시리얼 OQC 스캔·의뢰의 시리얼 판정 2건(#68 · 장부 P-101) — `W-04-03`·`P-04-06` 소유다: 281.
    // 검사표 기준 등록·수정·확정 3건(#89 · 장부 P-102) — `W-06-24` 소유다: 284.
    // 검사표 열기·머리·단계·NG 4건(#89 · 장부 P-102) — `P-02-15`·`W-03-13` 소유다: 288.
    // 검사표 서명·승인·확인·승인 취소 4건(#89 · 장부 P-102) — `W-03-14` 소유다: 292.
    // 작업 세션 강제 종료 1건(장부 P-108) — `W-02-05` 소유다: 293.
    // 입고 줄·출하 줄 현황 2건(장부 P-119) — `W-02-09` 소유다: 295.
    // 정방향·역방향 목록·사슬 4건(장부 P-119) — `W-02-09` 소유다: 299.
    // W/O 일자별 실적 1건(장부 P-122) — `W-02-05`·`W-02-08` 소유다: 300.
    // 검사기준 작성중 버전 취소 1건(#198 · 장부 P-128) — `W-06-02` 소유다: 301.
    // 인계작업 알림 설정 3건(#190 · 장부 P-134) — `W-CO-14` 소유다: 304.
    // 검사기준 엑셀 올리기 1건(#199 · 장부 P-140) — `W-06-02` 소유다: 305.
    // 기간별 이력의 투입 줄·포장 줄 2건(장부 P-151) — `W-02-09` 소유다: 307.
    // PQC 생략 요청·실행 2건(#212 · 장부 P-152) — `W-03-11`(실행은 `W-03-09` 도) 소유다: 309.
    // 위치 랙 만들기·지우기 2건(위치 ③b) — `W-06-07` 소유다: 311.
    // 위치 이동 1건(위치 ⑤) — `M-01-10` 소유다: 312.
    // 위치 품목 제한 조회·바꾸기 2건 — `W-06-07` 소유다: 314.
    // 적치 규칙 7건 제거(사용자 결정 2026-10-29) — 그 중 403 을 선언한 4건이 빠진다: 310.
    // 검사표 기준 폐기 · 작성 취소 2건 — `W-06-24` 소유다(omf-all-around#214): 312.
    // 줄마다 입하 한 건 1건(장부 P-117) — `M-01-01`·`W-01-03` 소유다: 313.
    // 외자 발주 통관번호 받아오기 1건(장부 P-143) — `W-06-10` 소유다: 314.
    // 입하 미배정 목록·배정 후보 2건(장부 P-115) — `W-01-03` 소유다: 316.
    // 입하 배정 더하기·빼기 2건(장부 P-115) — `W-01-03` 소유다: 318.
    // ERP 받기 표별 상태·지금 읽기 2건(장부 P-81) · ERP 창고 1건(장부 P-147) — 연계 메시지 목록·일괄 재처리의 권한이다: 321.
    // 입고 기본값 1건(장부 P-150) — 입고 처리의 권한이다: 322.
    // 검사기준 버전 도면 추가·바꾸기·빼기 3건 — `W-06-02` 소유다(omf-all-around#227): 325.
    // 공지 확인·닫기 2건의 403 을 뺐다 — 로그인만 보는 자리가 됐다(omf-all-around#229): 323.
    // 부서 생산 창고 조회·바꾸기 2건 — `W-06-06` 소유다(omf-all-around#66): 325.
    // 운영 정책 상세 1건 — `W-05-01`·`W-CO-15` 가 읽는다(W-CO-15 는 근무일 행만 · omf-all-around#66): 326.
    // 출고 요청 수정·취소·이력 3건 — `W-02-11` 소유다(omf-all-around#66): 329.
    // 생산 창고 예정·부족 1건 — `W-02-10`·`W-02-11`(omf-all-around#66): 330.
    // 쓸 수 있는 양 1건 — `W-02-10`(omf-all-around#232): 331.
    // 창고 보충 관리 품목·실행 시각 6건 — `W-02-12`(omf-all-around#230): 337.
    // 창고 보충 직접 요청·잔량 마감 2건 — `W-02-12`(omf-all-around#230): 339.
    // 창고 보충 도착 대기·개별·일괄 수령 3건 — `W-02-12`(omf-all-around#230): 342.
    // 창고 보충 자동 보충 실행 기록 1건 — `W-02-12`(omf-all-around#230): 343.
    // 작성중 Rev 취소 1건 — `W-06-01`(omf-all-around#231): 344.
    // 계획 제안 조회·선택 확정 2건 — `W-02-01`·`W-02-02`: 346.
    // 원인코드 마스터 4건 삭제(omf-all-around#239): 342.
    // 대시보드 제품군별 불량 · 설비 상세 · 상태별 LOT 목록 3건(omf-all-around#251) — 로그인만 보는 자리(LOGIN_ONLY_OPERATIONS): 345.
    // 검사기준 복사 — `W-06-02` · 검사표 기준 재사용 — `W-06-24`(omf-all-around#255): 347.
    // 검사기준 버전 재사용 — `W-06-02`(omf-all-around#258): 348.
    // 자재 관리 LOT 발행·대기 목록·폐기 4 — `P-01-01`·`W-01-14` · 공급사·품목 기본 정보 4 — `W-06-25`(피처 005): 356.
    // 입하 LOT 조회 2 — `M-01-01`·`M-01-03`·`W-01-16`·`W-01-01` · 받기·공급사 LOT 2 — `M-01-01` · 해제 1 — `M-01-01`·`M-01-03`(피처 005 S4): 361.
    // 입하 마감 1 — `M-01-01`·`M-01-03` · 마감 취소 1 — `M-01-03`(피처 005 S5): 363.
    // IQC 결과 삭제 1 — `W-01-01`(피처 005 S8): 364.
    // IQC 판정 확정·확정 취소 2 — `W-01-15`(피처 005 S9): 366.
    // 자재 관리 LOT 분리·미리 보기 2 — `W-01-01`(피처 005 S11): 368.
    // W-01-16 배정 후보·배정 수정·최종 마감 3 — `W-01-16`(피처 005 S12): 371.
    // 생산계획 근무일 판정 1 — `W-02-01`·`W-02-02`: 372.
    // 제품 LOT OQC 스캔 1 — `W-04-03`: 373.
    // 계획 제안 보완값 재검증 1 — `W-02-01`·`W-02-02`: 374.
    // ERP W/O 감사 기록 조회 1 — `W-02-01`~`W-02-04`: 375.
    // 분할 LOT 라벨 목록 1 — `P-01-02`(피처 008): 376.
    // 배포 전 자재 소요·단위 환산 1 — `W-02-04`: 377.
    // 적치 대기 LOT 목록·확인·위치 판정 3 — `M-01-05`·`M-01-07`(피처 009): 380.
    // 적치·임시 적치 2 — `M-01-05`·`M-01-07`(피처 009): 382.
    // 검사 의뢰 첨부 LOT 연결 — `W-01-01`·`W-04-03`(omf-all-around#296): 383.
    // LOT 통째 피킹 1 — `M-04-01`(피처 010 S2): 384.
    // OQC 불합격 LOT 교체·출하 관리 코드 2건(피처 010 S4): 386.
    // 지시서 코드 해석·출하 완료 2건(피처 010 S5): 387.
    // PDA 적치 기록 1 — `M-01-05`·`M-01-07`(피처 011 · omf-all-around#325): 388.
    // 단말 다시 사용 1 — `W-CO-06`(omf-all-around#333): 389.
    // 출하작업지시 공장 지정 PUT 삭제(피처 012 D-1 · omf-all-around#338): 388.
    // 지시서 코드 해석 403 BUSINESS_UNIT_MISMATCH(피처 012 FR-013): 389.
    // 생산 LOT 분리 스캔 조회·분리·목록 3 — `P-04-08`·`M-04-05`(피처 013 · omf-all-around#303): 392.
    // PDA 분리 확인 1 — `M-04-05`(피처 013): 393.
    // 긴급 IQC 생략 요청·실행 2건 삭제(omf-all-around#353): 391.
    // PQC·OQC 생략 요청·실행 4건 삭제(omf-all-around#353): 387.
    // 특채 적용 삭제 — 결재 없이 저장 때 바로 적용(omf-all-around#352): 386.
    // 자재 관리 LOT 공급사·품목·탭·번호 찾기 3 — `P-01-01`·`W-01-14`(피처 014 · omf-all-around#349): 389.
    // 출력 전 자재 관리 LOT 수정 1 — `P-01-01`·`W-01-14`(피처 014 S4): 390.
    // 자재 관리 LOT 공급사 목록 1 — `P-01-01`·`W-01-14`(피처 014 S5 · 세 칸): 391.
    // 검사 기준 승인 1건 삭제 — `W-06-02`: 390.
    // LOT 목록 둘 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 392.
    // 번호 풀기 1 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 393.
    // 자재 기준 정방향 계보 1 — `W-02-13`(피처 015 · omf-all-around#355): 394.
    // 제품 기준 역방향 계보 1 — `W-02-14`(피처 015 · omf-all-around#355): 395.
    // 엑셀 내보내기 2 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 397.
    // 교대 관리 3 — 등록·수정·중지 `W-06-26`(omf-all-around#318): 400.
    // 교대 다시 사용 1 — `W-06-26`(omf-all-around#318): 401.
    // BOM 구성 자재 가용 수량 1 — `W-02-01`·`W-02-02`·`W-02-04`(omf-all-around#320): 402.
    // 부서 생산 창고 조회·바꾸기 2건 삭제 — `W-06-06`(사용자 결정 2026-11-25): 400.
    // 반납 입고 LOT 조회·W/O 로 찾기 둘 — `P-01-03`·`M-01-15`(피처 019 · omf-all-around#367): 403.
    // 반납 입고 받는 위치 조회 하나 — `P-01-03`·`M-01-15`(피처 019 T037 · omf-all-around#367): 404.
    // W/O 최종 마감·미리보기 둘 — `W-02-05-FINAL`·`W-02-05`(피처 017 · omf-all-around#363): 406.
    // 자재 관리 LOT P/O 목록·라인 목록 둘 — `P-01-01`·`W-01-14`(사용자 2026-11-30): 408.
    // W/O 출고 LOT·소모 조정 목록·등록·취소 넷 — `W-02-05`·`W-02-05-FINAL`·`P-02-03`·`P-02-16`(피처 020 · omf-all-around#370): 412.
    // 통째 지시서 LOT 집기·집기 취소 둘 — `M-01-16`(피처 021 · omf-all-around#374): 419.
    // 반제품 후보 1 — `W-02-05`·`P-02-03`(피처 018 · omf-all-around#365): 422.
    // 관리자 반제품 투입 확인 1 — `W-02-05-FINAL`(피처 018 · omf-all-around#365): 423.
    // 반제품 수량 이력·조정 2 — `W-03-01`·`W-03-01-WIP-ADJ`(피처 018 · omf-all-around#365): 425.
    // 대기 자재 관리 LOT 나누기 1 — `P-01-01`·`W-01-14`(사용자 2026-12-02): 426.
    // 재고 직접 등록 · 고쳐 다시 상신 2 — `W-01-17`(omf-all-around#376 · 반영은 마지막 승인이 한다): 428.
    // 직접 등록 LOT 라벨 목록 1 — `P-06-03`(omf-all-around#376): 429.
    // 재고 직접 등록 발주 연결 · 작업지시 연결 2 — `W-01-17`(omf-all-around#383): 431.
    // 실적 정정 상신 `:request-approval` 1 을 뺐다(실적 정정 POP 전환 · 사용자 2026-12-02): 430.
    // 출하 단위 6 — `P-04-05` 를 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 424.
    // 취급 단위 쓰기 3(생성·:pack·구성 정정)을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 421.
    // 배분 포장 PUT · 포장 이력 조회를 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 419.
    // 출하 피킹 빼기 `:unpick` 1 — `M-04-01`(omf-all-around#403): 420.
    // 검사기준 버전 원본 파일 붙이기·빼기 2 — `W-06-02`(사용자 결정 2026-12-07): 422.
    // 검사 기준 준비 상태 1 — `W-04-01`(사용자 결정 2026-12-09): 423.
    // 자동 보충 지금 실행 `:run` 1 — `W-02-12`(omf-all-around#230 후속): 424.
    // W/O 자재 넘김 받을 수 있는 W/O `transfer-targets` 1 — `W-02-05`·`P-02-16`(사용자 결정 2026-12-10): 425.
    // 자동 보충 켜고 끄기 `…/auto` 1 — `W-02-12`(사용자 결정 2026-12-10): 426.
    // 자동 보충 기록 `…/history` 1 — `W-02-12`(사용자 결정 2026-12-10): 427.
    // 0시 자동 배포 켜고 끄기 GET · PUT 2 — `W-02-11`·`W-02-12`(사용자 결정 2026-12-10): 429.
    // 작업 시작 취소 `:cancel-start` 1 — `P-02-01`(omf-all-around#484): 430.
    // 이관 예정 확정 `transfer-plans:settle` 1 — `W-02-05-FINAL`·`P-02-16`(C안 · 사용자 결정 2026-12-10): 431.
    // 퍼지 목록·기록·취소 3 — `P-02-04`(목록은 `W-02-05` 도 · 사용자 결정 2026-12-11): 434.
    // 소모 조정 한 번에 등록 `close-adjustments:batch` 1 — `W-02-05-FINAL`(개편 ④b · 사용자 결정 2026-12-12): 435.
    // 외자 발주 통관번호 고르기 1 — `W-01-09`·`W-01-16`·`W-06-10`(사용자 결정 2026-12-14): 436.
    // 첨부 연결 LOT 바꾸기 `attachments:relink-lots` 1 — IQC·OQC(omf-all-around#493): 437.
    // 재고 직접 등록 엑셀 묶음 검사 `stock-direct-registration-batches:validate` 1 — `W-01-17`(omf-all-around#495): 438.
    // 재고 직접 등록 엑셀 묶음 등록 1 — `W-01-17`(omf-all-around#495): 439.
    // 검사 수동 등록 1 — 종류별 W-01-01 · W-03-11 · W-04-03(사용자 결정 2026-12-15): 440 · 수정 · 취소 2: 442.
    // 투입 미리 판정(사용자 결정 2026-12-16): 443.
    // 생산 창고 OQC 스캔 조회(사용자 결정 2026-12-16): 444 · 판정 저장: 445.
    // ERP W/O 엑셀 업로드 검사 · 등록 2 — `W-02-01`(사용자 결정 2026-12-17): 447.
    // ERP 로 보내는 내용 조회 1 — `W-06-10`·`W-06-12`(사용자 결정 2026-12-17): 448.
    // 공장별 ERP 받기 · 보내기 설정 2 — 조회 `W-06-10`·`W-06-12`, 저장 `W-06-10`(사용자 결정 2026-12-17): 450.
    // 계획 밀기 미리 보기 1 — `W-02-02`(사용자 결정 2026-12-17): 451 · 밀기 1: 452.
    // XRF 재질 등록 · 수정 · 사용 안 함 · 다시 사용 4 — `W-06-27`(사용자 결정 2026-12-17): 456.
    // 검사 대기 기준 최신판 확인·적용 2 — W-01-01(사용자 결정 2026-12-18): 458.
    // 물류 문서 취소 요청 거두기 — W-01-13(사용자 결정 2026-12-20): 459.
    // 이동 중 재고 4 — W-02-12 · W-01-07 · W-06-10 · W-06-12(사용자 결정 2026-12-21): 463.
    // 창고 간 수불 2 — W-02-12(사용자 결정 2026-12-21): 465.
    // W/O별 자재 준비 3 — W-02-12(사용자 결정 2026-12-21): 468.
    // 실적 저장 전 초과 확인 1 — P-02-04(사용자 결정 2026-12-21): 469.
    // 실적 취소 1 — P-02-04 · P-04-03(사용자 결정 2026-12-21): 470.
    // 피킹 봉지 빼기 1 — M-01-08(사용자 결정 2026-12-21): 471.
    // 공장별 품목 OQC 자동 의뢰 지정 조회·저장 2 — W-04-03(사용자 결정 2026-12-21): 473.
    // 품목-생산라인 연결 등록·수정 2 — W-05-12(사용자 결정 2026-12-21): 475.
    // 품목-생산라인 연결 엑셀 일괄 검사 1 — W-05-12(사용자 결정 2026-12-21): 476.
    // 품목-생산라인 연결 엑셀 일괄 등록 1 — W-05-12(사용자 결정 2026-12-21): 477.
    // 묶음 라벨 목록 1 — P-01-02(사용자 결정 2026-12-23): 478.
    // 창고 간 수불 전표별 목록 1 — W-02-12(사용자 결정 2026-12-23): 479.
    // PDA 자재 피킹 출고 취소 1 — M-01-08 · M-01-16(사용자 결정 2026-12-25): 480.
    // 자재별 재고 목록 1 — W-01-07(사용자 승인 2026-12-25): 481.
    // 자재를 쓰는 품목 목록 1 — W-01-07(사용자 승인 2026-12-25): 482.
    // 생산 창고 OQC 판정 취소 1 — P-04-11(사용자 결정 2026-12-25): 483.
    // ERP 하루 묶음에 든 전표 1 — W-06-10 · W-06-12(사용자 결정 2026-12-25): 484.
    // 교환품 후보 1 — W-01-16(사용자 결정 2026-12-25): 485.
    // 교환품 표시 수정 1 — W-01-16(사용자 결정 2026-12-25): 486.
    // 공장간 교환품 후보 · 표시 수정 2 — M-01-10 · W-01-01 · W-03-10(사용자 결정 2026-12-25): 488.
    // 불합격 처리 이력 1 — W-01-01 · W-03-10(사용자 결정 2026-12-25): 489.
    // 불합격 처리 이력 상세 1(사용자 결정 2026-12-25): 490.
    // ERP 에 안 올린 반품 · 반송 1(사용자 결정 2026-12-25): 491.
    // 창고 PDA 보류 등록 취소 1 — M-01-04(사용자 결정 2026-12-25): 492.
    // 생산 창고 OQC 에서 가져올 LOT 1 — P-04-11(사용자 결정 2026-12-25): 493.
    // 반품 · 폐기 PDA 반출 확정 1 — M-01-08 · 확정 전 공급사 반품 취소 1 — W-01-05(사용자 결정 2026-12-25): 495.
    // 받기 전 재고 이동 반출 취소 1 — M-01-10(사용자 결정 2026-12-25): 496.
    // 금형 확인 1 — P-02-03(사용자 결정 2026-12-26): 497.
    // 품목 단위 피킹 1 — M-01-08(사용자 결정 2026-12-26): 498.
    // 품목의 생산 창고 1 — W-06-05(사용자 결정 2026-12-26): 499.
    // 수불 줄 목록 1 — W-01-07(사용자 승인 2026-12-26): 500.
    // 위치별 재고 목록 · 구역 목록 2 — P-06-02 단말 전용(사용자 승인 2026-12-26): 502.
    // 라벨 발행 대상 목록 3 — P-05-03 · P-06-01 단말 전용(사용자 승인 2026-12-26): 505.
    // 출고 LOT 라벨 통합 목록 1 — P-01-02 · P-06-03 단말 전용(사용자 승인 2026-12-26): 506.
    // 여러 W/O 의 배포 전 자재 소요 1 — W-02-04(사용자 결정 2026-12-26): 507.
    expect(declares403).toHaveLength(507);
    // ⭐ 2026-09-09 — 미등록이 0 이 됐다. 옛 단언은 `covered.length >= 152` 하한이라 «되돌려도
    // 안 깨지는» 절이 됐다. 전건 일치로 조인다 — 새 오퍼레이션이 403 을 선언하면서 권한을
    // 안 등록하면 여기서 **이름째** 드러난다.
    // ⛔ 그 자리가 비면 `permission.guard.ts:48` 이 «런타임에» Error 를 던진다(공유계약 F-6).
    //    던짐 자체는 `permission.guard.spec.ts` 가 단위로 잡는다 — e2e 로는 더 이상 못 만든다.
    expect(missing).toEqual([]);
  });

  /**
   * ⭐ 계약이 «이름 적은» 호출 셸이 빠지면 그 화면 담당자가 조용히 403 을 받는다. 도출표는
   * 요구서 §3 에서 나오므로 계약 description 만 아는 셸은 잡히지 않는다 — 통보 181·189 가
   * 그 사고 둘이다. 수동표에 넣어도 «아무것도 그것을 지키지 않아» 지우면 그대로 사라진다.
   */
  it('⛔ 결재함 목록에 계약이 이름 적은 호출 셸이 전부 있다 — 통보 189', () => {
    // `assignedToMe` 「승인 화면은 관리웹뿐이라(W-CO-09)」 — 품질 승인 처리(W-03-09)는 없앴다(#352).
    expect(OPERATION_PERMISSIONS['GET /app/approval-requests']).toEqual(expect.arrayContaining(['W-CO-09']));
  });

  // 품질 승인 처리(W-03-09)를 없애며 승인·반려는 결재함(W-CO-09)으로 옮겼다(omf-all-around#352) — 빠지면 아무도 승인하지 못한다.
  it('⛔ 결재 승인·반려는 결재함 권한으로 한다 — 없앤 W-03-09 가 남지 않는다', () => {
    for (const action of ['approve', 'reject']) {
      expect(OPERATION_PERMISSIONS[`POST /app/approval-requests/{approvalRequestId}:${action}`]).toEqual(['W-CO-09']);
    }
    expect(Object.values(OPERATION_PERMISSIONS).some((screens) => screens.includes('W-03-09'))).toBe(false);
  });

  /**
   * ⛔ 위 189 와 «같은 사고»의 나머지 반쪽이다. `W-03-10` 은 DR-008 로 2026-08-13 «신설»돼 도출
   * 원천(요구서 §3)보다 새것이라 한 줄도 안 도출됐다. ⭐ 아래 넷 중 **조회 셋은 계약이 403 을
   * 선언하지 않아 `permission.guard.ts:40` 이 아예 보지 않는다** — 즉 **e2e 로는 영영 반증되지
   * 않는다.** 그 세 줄을 지켜 주는 것이 이 단언 하나뿐이다(PR #457 리뷰 Major-1).
   */
  it('⛔ 처분 판정 처리(W-03-10)가 계약이 이름 적은 네 자리에 전부 있다 — 통보 181', () => {
    for (const key of [
      'POST /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances',
      'GET /quality/nonconformances/{nonconformanceId}',
    ]) {
      expect(OPERATION_PERMISSIONS[key]).toContain('W-03-10');
    }
  });

  // 처분을 IQC·OQC 판정 화면의 처분 상자로 옮겼다(omf-all-around#354) — 두 화면 권한만 가진 검사자도 처분한다.
  it('⛔ 처분 상자의 조회·판정·특채·재작업 발행을 IQC(W-01-01)·OQC(W-04-03) 권한으로도 한다 — #354', () => {
    for (const key of [
      'POST /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances/{nonconformanceId}/disposition-decisions',
      'GET /quality/nonconformances',
      'GET /quality/nonconformances/{nonconformanceId}',
      'POST /quality/nonconformances/{nonconformanceId}:issue-rework-work-order',
      'POST /quality/concessions',
    ]) {
      expect(OPERATION_PERMISSIONS[key]).toEqual(expect.arrayContaining(['W-01-01', 'W-03-10', 'W-04-03']));
    }
  });

  it('⛔ 발행 POST에 검사성적서 호출 셸이 있다 — I-27 R11', () => {
    expect(OPERATION_PERMISSIONS['POST /app/document-issues']).toEqual(
      expect.arrayContaining(['W-04-03']),
    );
  });

  // `:per-line` 은 입하 등록과 같은 권한이다 — PDA(M-01-01)와 웹 입하 등록(W-01-03) 둘 다(장부 P-117).
  it('⛔ 입하 등록·줄마다 입하에 PDA 와 웹 입하 등록 화면이 함께 있다 — 장부 P-117', () => {
    expect(OPERATION_PERMISSIONS['POST /logistics/inbound-receipts']).toEqual(['M-01-01', 'W-01-03']);
    expect(OPERATION_PERMISSIONS['POST /logistics/inbound-receipts:per-line']).toEqual(['M-01-01', 'W-01-03']);
  });

  // P-06-01(창고 적재 위치 라벨 발행)은 설계 밖 화면이라 도출표가 영영 주지 않는다 — 장부 P-28.
  it('⛔ 발행 POST에 창고 적재 위치 라벨 발행 화면이 있다 — 장부 P-28', () => {
    expect(OPERATION_PERMISSIONS['POST /app/document-issues']).toContain('P-06-01');
  });

  // W-03-11(PQC 검사 등록·조회)은 설계 밖 관리웹 화면이다 — 장부 P-51. 도출된 화면이 빠지지 않아야 한다.
  it('⛔ 검사 결과 저장에 관리웹 PQC 화면이 도출된 화면들과 함께 있다 — 장부 P-51', () => {
    expect(OPERATION_PERMISSIONS['POST /quality/inspection-results']).toEqual(
      expect.arrayContaining(['W-01-01', 'W-04-03', 'W-03-11']),
    );
  });

  // PQC 검사 등록·조회(W-03-11)도 검사 의뢰에 파일을 붙여 확정한다 — omf-all-around#493.
  it('⛔ 첨부 올리기에 IQC·OQC 와 함께 PQC 화면이 있다 — #493', () => {
    expect(OPERATION_PERMISSIONS['POST /app/attachments']).toEqual(
      expect.arrayContaining(['W-01-01', 'W-04-03', 'W-03-11']),
    );
  });

  // W-06-16~23(ERP 데이터 조회 8)은 IA 밖에서 생긴 관리웹 화면이다 — 장부 P-71. 그 화면이 부르는 조회는 계약에
  // 403 이 없어 지금은 게이트가 보지 않는다. 사본이 403 을 붙이면 여기가 빨개진다 — 그때 W-06-16~23 만 가진 역할을
  // 지키는 것은 아래 시험(도출표가 이미 그 화면을 싣는다)이다.
  it('⛔ ERP 데이터 조회 화면 여덟이 부르는 조회는 계약에 403 이 없다 — 장부 P-71', () => {
    const reads = [
      'GET /mdm/code-groups',
      'GET /mdm/code-values',
      'GET /mdm/workers',
      'GET /mdm/workers/{workerId}',
      'GET /mdm/items',
      'GET /mdm/items/{itemId}',
      'GET /mdm/partners',
      'GET /mdm/partners/{partnerId}',
      'GET /mdm/partners/{partnerId}/roles',
      'GET /mdm/plants',
      'GET /mdm/business-units',
      'GET /mdm/uoms',
      'GET /planning/boms',
      'GET /planning/boms/{bomId}/components',
      'GET /logistics/purchase-orders',
      'GET /logistics/purchase-orders/{purchaseOrderId}',
      'GET /logistics/sales-orders',
      'GET /logistics/sales-orders/{salesOrderId}',
      'GET /planning/production-orders',
      'GET /planning/production-orders/{productionOrderId}',
    ];
    // 오타 난 키는 403 이 «없어» 보인다 — 헛통과를 막는다.
    expect(reads.filter((key) => !registry.has(key))).toEqual([]);

    const gated = reads.filter((key) => {
      const responses = (registry.get(key)?.operation as { responses?: Record<string, unknown> })
        .responses;
      return responses !== undefined && '403' in responses;
    });
    expect(gated).toEqual([]);
  });

  // 요구서 §3-15~§3-22(설계 omf-mes#666)가 화면마다 부르는 조회를 적었고, 도출표가 그것을 옮겼다. 이 화면 코드만
  // 가진 역할이 자기 화면의 조회를 «하나라도» 못 부르면 그 탭이 빈 표나 이름 없는 코드로 선다.
  it('⛔ ERP 데이터 조회 화면 여덟이 자기가 부르는 조회에 실려 있다 — 장부 P-71', () => {
    const readsByScreen: Record<string, string[]> = {
      'W-06-16': ['GET /mdm/workers', 'GET /mdm/workers/{workerId}'],
      'W-06-17': ['GET /mdm/items', 'GET /mdm/items/{itemId}', 'GET /mdm/code-values', 'GET /mdm/uoms'],
      'W-06-18': [
        'GET /planning/boms',
        'GET /planning/boms/{bomId}/components',
        'GET /mdm/items',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
        'GET /mdm/uoms',
      ],
      'W-06-19': [
        'GET /mdm/partners',
        'GET /mdm/partners/{partnerId}',
        'GET /mdm/partners/{partnerId}/roles',
      ],
      'W-06-20': ['GET /mdm/code-groups', 'GET /mdm/code-values'],
      'W-06-21': [
        'GET /logistics/purchase-orders',
        'GET /logistics/purchase-orders/{purchaseOrderId}',
        'GET /mdm/partners',
        'GET /mdm/plants',
        'GET /mdm/uoms',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
      ],
      'W-06-22': [
        'GET /logistics/sales-orders',
        'GET /logistics/sales-orders/{salesOrderId}',
        'GET /mdm/partners',
        'GET /mdm/uoms',
        'GET /mdm/items/{itemId}',
        'GET /mdm/code-values',
      ],
      'W-06-23': [
        'GET /planning/production-orders',
        'GET /planning/production-orders/{productionOrderId}',
        'GET /mdm/items',
        'GET /mdm/items/{itemId}',
        'GET /mdm/business-units',
        'GET /mdm/plants',
        'GET /mdm/uoms',
        'GET /mdm/code-values',
      ],
    };

    const missing = Object.entries(readsByScreen).flatMap(([screen, keys]) =>
      keys
        .filter((key) => !(OPERATION_PERMISSIONS[key] ?? []).includes(screen))
        .map((key) => `${screen} → ${key}`),
    );
    expect(missing).toEqual([]);
  });

  it('⛔ 실사 치환은 PDA(M-01-11)와 현황 관리(W-01-07), 마감은 현황 관리 — I-15 통보 274·275 · omf-all-around#393', () => {
    expect(OPERATION_PERMISSIONS['PUT /inventory/counts/{inventoryCountId}/lines']).toEqual([
      'M-01-11',
      'W-01-07',
    ]);
    expect(OPERATION_PERMISSIONS['POST /inventory/counts/{inventoryCountId}:close']).toEqual([
      'W-01-07',
    ]);
  });

  it('⛔ 배포 화면(W-02-04)이 다시 읽는 유효성·상세를 부를 수 있다 — PLAN-WO-01 W6', () => {
    for (const key of [
      'GET /production/work-orders/{workOrderId}/validation',
      'GET /production/work-orders/{workOrderId}',
    ]) {
      // 도출된 화면이 빠지면 안 된다 — 합집합이어야 한다.
      expect(OPERATION_PERMISSIONS[key]).toEqual(expect.arrayContaining([...DERIVED_PERMISSIONS[key], 'W-02-04']));
    }
  });
});

describe('피처 012 — 출하 취소·확정 권한(R-6 · D-11 · FR-024)', () => {
  it('US5-5·D-11 취소 요청·실행은 W-04-12, 미확정 확정은 W-04-05·W-04-12 그대로 — W-04-02 만으로는 열리지 않는다', () => {
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:request-cancel']).toEqual(['W-04-12']);
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:cancel']).toEqual(['W-04-12']);
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:confirm']).toEqual(expect.arrayContaining(['W-04-05', 'W-04-12']));
    expect(OPERATION_PERMISSIONS['POST /logistics/shipments/{shipmentId}:confirm']).not.toContain('W-04-02');
  });

  it('D-11·T064 W-04-02 「출하」 칸이 부르는 조회 넷은 W-04-02·W-04-12 근거를 함께 갖는다', () => {
    for (const key of ['GET /logistics/shipment-requests', 'GET /logistics/shipment-requests/{shipmentRequestId}', 'GET /logistics/shipments', 'GET /logistics/shipments/{shipmentId}']) {
      expect(DERIVED_PERMISSIONS[key]).toEqual(expect.arrayContaining(['W-04-02', 'W-04-12']));
    }
  });
});
