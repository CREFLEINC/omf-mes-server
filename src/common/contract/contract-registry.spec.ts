import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContractRegistry, defaultContractsDir } from './contract-registry';

describe('ContractRegistry', () => {
  const registry = ContractRegistry.load();

  // ⛔ 계약이 바뀌면 이 수치부터 깨진다 — 그것이 이 검사의 뜻이다. 고치기 전에
  // 「무엇이 늘고 줄었나」를 `pnpm contracts:check` 로 확인한다.
  // 490(6d03a44) → 487(a6a87e1) — 물류 문서별 취소 6건이 다형 2건으로 합쳐지고(-4)
  // 실적 정정 승인 상신 1건이 늘었다(+1). FR-005 이행 공장 지정 PUT 1건 추가: 488.
  // SHIP-UNIT-01 출하 단위 6건을 사본에 선반영했다(장부 P-24): 494.
  // 테스트용 ERP W/O 등록 1건(장부 P-30): 495.
  // 재작업 W/O 발행 1건(장부 P-33): 496. 계정-작업자 연결 2건(장부 P-38): 498. 검사 대상 이력 1건(#61 · 장부 P-55): 499. IQC 생략 실행 1건(장부 P-36): 500. 불량 기록 등록 1건(#106 · 장부 P-42): 501. 품목 설비·금형 매핑 3건 + 4M 추천 1건(장부 P-61): 505. 자재 LOT 영향 범위 1건(#108 · 장부 P-52): 506.
  // ERP W/O 자동 계획 재시도 1건(장부 P-67): 507. 특채 요청·적용 2건(#84 · 장부 P-79): 509. OQC 생략 요청·실행 2건(#119 · 장부 P-83): 511. 품목 검사 수준 3건 + 전환 이력 1건(#64 · 장부 P-87): 515. 부서×이벤트 알림 설정 4건(#160 · 장부 P-92): 519. Zalo 연결 2건(#160 · 장부 P-96): 521. 발송 이력 2건(#160 · 장부 P-98): 523. 시리얼 OQC 조회 2건(#68 · 장부 P-101): 525. 검사표 기준 5건(#89 · 장부 P-102): 530. 검사표 입력 5건(#89 · 장부 P-102): 535. 검사표 목록·서명 5건(#89 · 장부 P-102): 540. 투입 자재 계보 조회 3건(#166 · 장부 P-107): 543. 작업 세션 강제 종료 1건(장부 P-108): 544. 발주 하나의 입고 진행 1건(#805 · 장부 P-110): 545. 입고 단계 칩의 수 1건(#805 · 장부 P-110): 546. 입고 줄·출하 줄 현황 2건(장부 P-119): 548. 정방향·역방향 4건(장부 P-119): 552. W/O 일자별 실적 1건(장부 P-122): 553. 검사기준 작성중 버전 취소 1건(#198 · 장부 P-128): 554. 인계 작업 종류·인계작업 알림 설정 4건(#190 · 장부 P-134): 558. 단말 작업 수 1건(#190 · 장부 P-137): 559. 검사기준 엑셀 올리기 1건(#199 · 장부 P-140): 560. 기간별 이력의 투입 줄·포장 줄 2건(장부 P-151): 562. PQC 생략 요청·실행 2건(#212 · 장부 P-152): 564.
  // 위치 랙 만들기·지우기 2건(위치 ③b): 566. 위치 이동 1건(위치 ⑤): 567. 위치 품목 제한 2건: 569.
  // 적치 규칙 7건 제거(사용자 결정 2026-10-29): 562. 검사표 기준 폐기 · 작성 취소 2건(#214): 564.
  // 입하 예정 P/O 라인 목록 1건(#741 · 장부 P-78): 565. 줄마다 입하 한 건 1건(장부 P-117): 566. 외자 발주 통관번호 받아오기 1건(장부 P-143): 567.
  // 입하 미배정 목록·배정 후보 2건(장부 P-115): 569. 입하 배정 더하기·빼기 2건(장부 P-115): 571.
  // ERP 받기 표별 상태·지금 읽기 2건(장부 P-81): 573. ERP 창고 1건(장부 P-147): 574.
  // 입고 기본값 1건(장부 P-150): 575. 검사기준 버전 도면 추가·바꾸기·빼기 3건(omf-all-around#227): 578.
  // 부서 생산 창고 조회·바꾸기 2건(omf-all-around#66): 580.
  // 출고 요청 수정·취소·이력 3건(omf-all-around#66): 583.
  // 생산 창고 예정·부족 조회 1건(omf-all-around#66): 584.
  // 쓸 수 있는 양 1건(omf-all-around#232): 585.
  // 창고 보충 관리 품목 4건·실행 시각 2건(omf-all-around#230): 591. 직접 요청·잔량 마감 2건: 593. 도착 대기·수령 3건: 596. 실행 기록 1건: 597.
  // 계획 제안 조회·선택 확정 2건: 600.
  // 원인코드 마스터 6건 삭제(omf-all-around#239): 594.
  // 대시보드 제품군별 불량 · 설비 상세 2건 + 상태별 LOT 목록 계약에 옮김 1건(omf-all-around#251): 597.
  // 검사기준 복사 · 검사표 기준 재사용 2건(omf-all-around#255): 599.
  // 검사기준 버전 재사용 1건(omf-all-around#258): 600.
  // 자재 관리 LOT 발행·대기 목록·폐기 4건 · 공급사·품목 기본 정보 4건(피처 005 · omf-all-around#254): 608.
  // 입하 LOT 조회 2·받기·해제·공급사 LOT 3건(피처 005 S4): 613.
  // 입하 마감·마감 취소 2건(피처 005 S5): 615. IQC 결과 삭제 1건(피처 005 S8): 616.
  // IQC 판정 확정·확정 취소 2건(피처 005 S9): 618.
  // 자재 관리 LOT 분리·미리 보기 2건(피처 005 S11): 620. W-01-16 배정 후보·배정 수정·최종 마감 3건(S12): 623.
  // 생산계획 근무일 판정 1건: 624.
  // 제품 LOT OQC 스캔 1건: 625.
  // 계획 제안 보완값 재검증 1건: 626.
  // 추적 시스템 포장 입고이동 1건(flowtrack 연동 제안 §3-3): 627.
  // ERP W/O 감사 기록 조회 1건: 628.
  // 추적 시스템 출하 출고 1건(flowtrack 연동 제안 §3-4): 629.
  // 추적 시스템 마감 보고 1건(flowtrack 연동 제안 §3-5): 630.
  // 분할 LOT 라벨 목록 1건(피처 008 · omf-all-around#289): 631.
  // 배포 전 자재 소요·단위 환산 1건: 632.
  // 적치 대기 LOT 목록·확인·위치 판정 3건(피처 009 · omf-all-around#294): 635. 적치·임시 적치 2건: 637.
  // 검사 의뢰 첨부 LOT 연결(omf-all-around#296): 638.
  // LOT 통째 피킹 1건(피처 010 S2 · omf-all-around#305): 639.
  // OQC 불합격 LOT 교체·출하 관리 코드 2건(피처 010 S4): 641.
  // 지시서 코드 해석·출하 완료 2건(피처 010 S5): 643.
  // PDA 적치 기록 1건(피처 011 · omf-all-around#325): 644.
  // 단말 다시 사용 1건(omf-all-around#333): 645.
  // 출하작업지시 공장 지정 PUT 삭제(피처 012 D-1 · omf-all-around#338): 644.
  // 생산 LOT 분리 3건(피처 013 · omf-all-around#303): 647.
  // PDA 분리 확인 1건(피처 013 S3): 648.
  // 긴급 IQC 생략 요청·실행 2건 삭제(omf-all-around#353): 646.
  // PQC·OQC 생략 요청·실행 4건 삭제(omf-all-around#353): 642.
  // 특채 적용 삭제 1건(omf-all-around#352): 641.
  // 자재 관리 LOT 공급사·품목·탭·번호 찾기 3건(피처 014 · omf-all-around#349): 644.
  // 출력 전 자재 관리 LOT 수정 1건(피처 014 S4): 645.
  // 자재 관리 LOT 공급사 목록 1건(피처 014 S5 · 세 칸): 646.
  // 검사 기준 승인 1건 삭제: 645.
  // LOT 목록 둘 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 647.
  // 번호 풀기 1 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 648.
  // 자재 기준 정방향 계보 1 — `W-02-13`(피처 015 · omf-all-around#355): 649.
  // 제품 기준 역방향 계보 1 — `W-02-14`(피처 015 · omf-all-around#355): 650.
  // 엑셀 내보내기 2 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 652.
  // 교대 관리 4 — 등록·상세·수정·중지(omf-all-around#318): 656.
  // 교대 다시 사용 1(omf-all-around#318): 657.
  // BOM 구성 자재 가용 수량 1(omf-all-around#320): 658.
  // 부서 생산 창고 조회·바꾸기 2건 삭제 — 생산 창고는 창고 유형(사용자 결정 2026-11-25): 656.
  // 추적 시스템 수량 출고·재고 조회 2건(flowtrack 연동 제안 §3-5): 658.
  // 반납 입고 LOT 조회·W/O 로 찾기 둘(피처 019 · omf-all-around#367): 661.
  // 반납 입고 받는 위치 조회 하나(피처 019 T037 · omf-all-around#367): 662.
  // W/O 최종 마감·미리보기 둘(피처 017 · omf-all-around#363): 664.
  // 자재 관리 LOT P/O 목록·라인 목록 둘(POP P-01-01 · 사용자 2026-11-30): 666.
  // W/O 출고 LOT·소모 조정 목록·등록·취소 넷(피처 020 · omf-all-around#370): 670.
  // 통째 지시서 LOT 집기·집기 취소 둘(피처 021 · omf-all-around#374): 677.
  // 반제품 후보 하나(피처 018 · omf-all-around#365): 680.
  // 관리자 반제품 투입 확인 하나(피처 018 · omf-all-around#365): 681.
  // 반제품 수량 이력·조정 둘(피처 018 · omf-all-around#365): 683.
  // 대기 자재 관리 LOT 나누기 하나(사용자 2026-12-02): 684.
  // 재고 직접 등록 목록·상세·등록·다시 상신 넷 + 직접 등록 LOT 라벨 목록 하나(omf-all-around#376): 689.
  // 재고 직접 등록 발주 연결 · 작업지시 연결 둘(omf-all-around#383): 691.
  // 실적 정정 상신 `:request-approval` 하나를 뺐다(실적 정정 POP 전환 · 사용자 2026-12-02): 690.
  // 출하 단위 6 을 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 684.
  // 취급 단위 7 을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 677.
  // 배분 목록·배분 포장·포장 이력 3 을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 674.
  // 출하 피킹 빼기 `:unpick` 하나(omf-all-around#403): 675.
  // 검사기준 버전 원본 파일 붙이기·빼기 둘(사용자 결정 2026-12-07): 677.
  // 자재 투입 취소 `:cancel`(omf-all-around#479): 678.
  // W/O 작업 기록 `work-log`(POP 작업 이력 · 사용자 결정 2026-12-09): 679.
  // 검사 기준 준비 상태 `inspection-plans:readiness`(사용자 결정 2026-12-09): 680.
  // 자동 보충 지금 실행 `:run`(omf-all-around#230 후속): 681.
  // W/O 자재 넘김 받을 수 있는 W/O `transfer-targets`(사용자 결정 2026-12-10): 682.
  // 자동 보충 켜고 끄기 `…/auto`(사용자 결정 2026-12-10): 683.
  // 자동 보충 기록 `…/history`(사용자 결정 2026-12-10): 684.
  // 0시 자동 배포 켜고 끄기 GET · PUT(사용자 결정 2026-12-10): 686.
  // 작업 시작 취소 `:cancel-start`(omf-all-around#484): 687.
  // 이관 예정 확정 `transfer-plans:settle`(C안 · 사용자 결정 2026-12-10): 688.
  // 퍼지 목록·기록·취소(사용자 결정 2026-12-11): 691.
  // 소모 조정 한 번에 등록 `close-adjustments:batch`(개편 ④b · 사용자 결정 2026-12-12): 692.
  // 통관번호 후보 고르기 PUT `purchase-order-lines/{id}/customs-clearance`(#1438 · 사용자 결정 2026-12-14): 693.
  // 모바일 릴리스 조회·APK 2건(omf-mes-client#2150): 695.
  // 첨부 연결 LOT 바꾸기 `attachments:relink-lots`(omf-all-around#493 · 사용자 지시 2026-12-14): 696.
  // 재고 직접 등록 엑셀 묶음 검사 `stock-direct-registration-batches:validate`(omf-all-around#495): 697.
  // 검사 수동 등록(사용자 결정 2026-12-15): 700 · 수동 검사 수정 · 취소: 702.
  // POP 설치본 조회·내려받기 2건(사용자 결정 2026-12-15): 704.
  // 투입 미리 판정(사용자 결정 2026-12-16): 705.
  // 생산 창고 OQC 스캔 조회(사용자 결정 2026-12-16): 706 · 판정 저장: 707.
  // ERP W/O 엑셀 업로드 검사 · 등록(사용자 결정 2026-12-17): 709.
  // ERP 로 보내는 내용 조회(사용자 결정 2026-12-17): 710.
  // 공장별 ERP 받기 · 보내기 설정 조회 · 저장(사용자 결정 2026-12-17): 712.
  // 계획 밀기 미리 보기(사용자 결정 2026-12-17): 713 · 밀기: 714.
  // XRF 재질별 한도 6건(사용자 결정 2026-12-17): 720.
  // 대기 IQC 최신 기준 확인 · 적용 2건(#1587): 722.
  // 물류 문서 취소 요청 거두기: 723.
  // 이동 중 재고 4건(사용자 결정 2026-12-21): 727.
  // 창고 간 수불 2건(사용자 결정 2026-12-21): 729.
  // W/O별 자재 준비 3건(사용자 결정 2026-12-21): 732.
  // 실적 저장 전 초과 확인(사용자 결정 2026-12-21): 733.
  // 실적 취소(사용자 결정 2026-12-21): 734.
  // 피킹 봉지 빼기(사용자 결정 2026-12-21): 735.
  // 품목 OQC 자동 의뢰 지정 GET·PUT /quality/item-oqc-settings(#1658 · 사용자 결정 2026-12-21): 737.
  // 품목-생산라인 연결 목록 GET /mdm/item-production-lines(사용자 결정 2026-12-21): 738.
  // 품목-생산라인 연결 등록·수정 POST·PUT /mdm/item-production-lines(사용자 결정 2026-12-21): 740.
  // 품목-생산라인 연결 엑셀 일괄 검사 POST /mdm/item-production-line-imports:validate(사용자 결정 2026-12-21): 741.
  // 품목-생산라인 연결 엑셀 일괄 등록 POST /mdm/item-production-line-imports(사용자 결정 2026-12-21): 742.
  // 묶음 라벨 목록 GET /logistics/goods-issue-bundles(사용자 결정 2026-12-23): 743.
  // 창고 간 수불 전표별 목록 GET /logistics/warehouse-movement-documents(사용자 결정 2026-12-23): 744.
  // PDA 자재 피킹 출고 취소 POST /logistics/goods-issues/{goodsIssueId}:cancel(사용자 결정 2026-12-25): 745.
  // 자재별 재고 목록 GET /inventory/material-stocks(사용자 승인 2026-12-25): 746.
  // 자재를 쓰는 품목 목록 GET /planning/boms:where-used(사용자 승인 2026-12-25): 747.
  // 생산 창고 OQC 판정 취소 POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel(사용자 결정 2026-12-25): 748.
  // ERP 하루 묶음에 든 전표 GET /integration/messages/{integrationMessageId}/day-sources(사용자 결정 2026-12-25): 749.
  // 교환품 후보 GET /logistics/inbound-lots/{inboundLotId}/replacement-candidates(사용자 결정 2026-12-25): 750.
  // 교환품 표시 수정 PUT /logistics/inbound-lots/{inboundLotId}/replacements(사용자 결정 2026-12-25): 751.
  // 공장간 교환품 후보 · 표시 수정(사용자 결정 2026-12-25): 753.
  // 불합격 처리 이력 목록 · 상세(사용자 결정 2026-12-25): 755.
  // ERP 에 안 올린 반품 · 반송(사용자 결정 2026-12-25): 756.
  // 창고 PDA 보류 등록 취소(사용자 결정 2026-12-25): 757.
  // 생산 창고 OQC 에서 가져올 LOT(사용자 결정 2026-12-25): 758.
  it('계약 7파일에서 오퍼레이션 758건을 적재한다', () => {
    expect(registry.size).toBe(758);
  });

  it('METHOD path 키가 유일하다 — 파일이 겹쳐도 덮어쓰지 않는다', () => {
    // load() 가 겹침을 던지므로 여기까지 왔다는 것이 유일성의 증거다. 건수로 한 번 더 본다.
    expect(new Set(registry.keys()).size).toBe(registry.size);
  });

  it('템플릿 경로를 그대로 보존한다 — 중괄호를 풀면 계약과 대조할 수 없다', () => {
    const operation = registry.get('GET /app/roles/{roleId}');

    expect(operation).toMatchObject({
      method: 'GET',
      path: '/app/roles/{roleId}',
      source: 'mdm-기준정보.json',
    });
  });

  it('오퍼레이션 본문을 들고 있다 — 검증기가 여기서 스키마를 꺼낸다', () => {
    expect(registry.get('GET /app/permissions')?.operation).toHaveProperty('responses');
  });

  it('없는 키는 undefined 를 준다', () => {
    expect(registry.get('GET /없는/경로')).toBeUndefined();
    expect(registry.has('GET /없는/경로')).toBe(false);
  });

  it('계약 파일이 없는 디렉터리는 던진다 — 「0건 적재」를 정상으로 넘기지 않는다', () => {
    const empty = mkdtempSync(join(tmpdir(), 'contracts-'));

    expect(() => ContractRegistry.load(empty)).toThrow(/계약 파일이 없다/);
  });

  it('같은 오퍼레이션이 두 파일에 있으면 던진다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'contracts-'));
    const document = JSON.stringify({ paths: { '/x': { get: { summary: 'x' } } } });
    writeFileSync(join(dir, 'a.json'), document);
    writeFileSync(join(dir, 'b.json'), document);

    expect(() => ContractRegistry.load(dir)).toThrow(/겹친다: GET \/x/);
  });

  it('기본 경로가 저장소 루트의 contracts 다 — 운영 이미지의 /app/contracts 와 같은 상대 경로', () => {
    expect(defaultContractsDir()).toBe(join(process.cwd(), 'contracts'));
  });
});
