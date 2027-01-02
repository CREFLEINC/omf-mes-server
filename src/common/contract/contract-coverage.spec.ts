import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { collectContractBindings } from './contract-bindings';
import { ContractRegistry } from './contract-registry';

const SRC = join(__dirname, '../..');

describe('계약 커버리지', () => {
  const registry = ContractRegistry.load();

  it('@Contract 바인딩이 모두 계약에 실재한다', async () => {
    const bindings = await collectContractBindings(SRC);
    const phantom = bindings.filter((binding) => !registry.has(binding.key));

    expect(phantom).toEqual([]);
  });

  it('한 오퍼레이션을 두 핸들러가 주장하지 않는다', async () => {
    const bindings = await collectContractBindings(SRC);
    const byKey = new Map<string, string[]>();
    for (const binding of bindings) {
      byKey.set(binding.key, [...(byKey.get(binding.key) ?? []), binding.handler]);
    }
    const duplicated = [...byKey].filter(([, handlers]) => handlers.length > 1);

    expect(duplicated).toEqual([]);
  });

  it('⭐ 구현 커버리지를 보고한다 (n/544)', async () => {
    const bindings = await collectContractBindings(SRC);
    const implemented = new Set(bindings.map((binding) => binding.key)).size;

    // ⛔ 지금은 «보고»다. 도메인이 다 서면 이 단언을 registry.size 로 뒤집는다 —
    // 그 전환이 「최신 계약을 만족하는 서버 구축 완료」의 정의다.
    // eslint-disable-next-line no-console
    console.log(`계약 구현 커버리지: ${implemented}/${registry.size}`);

    // ⭐ **분모를 «센다».** 이 시험 이름이 「n/490」인 채로 실제가 487 이 되도록 아무도 몰랐다
    //    (부채 #337). 계약 사본을 당겨 분모가 바뀌면 여기가 빨개지고, 그때 목표 수를 다시 잡는다.
    // FR-005 출하작업지시 이행 공장 지정 PUT 1건: 원격 main 487 → 현 사본 488.
    // SHIP-UNIT-01 출하 단위 6 오퍼레이션(경로 5개 · 장부 P-24): 488 → 494.
    // 테스트용 ERP W/O 등록 1 오퍼레이션(장부 P-30): 494 → 495.
    // 재작업 W/O 발행 1 오퍼레이션(장부 P-33): 495 → 496.
    // 계정-작업자 연결 2 오퍼레이션(장부 P-38): 496 → 498.
    // 검사 대상 이력 1 오퍼레이션(#61 · 장부 P-55): 498 → 499.
    // IQC 생략 실행 1 오퍼레이션(장부 P-36): 499 → 500.
    // 불량 기록 등록 1 오퍼레이션(#106 · 장부 P-42): 500 → 501.
    // 품목 설비·금형 매핑 3 오퍼레이션 + 4M 설비·금형 추천 1(장부 P-61): 501 → 505.
    // 자재 LOT 영향 범위 1 오퍼레이션(#108 · 장부 P-52): 505 → 506.
    // ERP W/O 자동 계획 재시도 1 오퍼레이션(장부 P-67): 506 → 507.
    // 특채 요청·적용 2 오퍼레이션(#84 · 장부 P-79): 507 → 509.
    // OQC 생략 요청·실행 2 오퍼레이션(#119 · 장부 P-83): 509 → 511.
    // 품목 검사 수준 3 오퍼레이션 + 전환 이력 1(#64 · 장부 P-87): 511 → 515.
    // 부서×이벤트 알림 설정 4 오퍼레이션(#160 · 장부 P-92): 515 → 519.
    // Zalo 연결 2 오퍼레이션(#160 · 장부 P-96): 519 → 521.
    // 발송 이력 2 오퍼레이션(#160 · 장부 P-98): 521 → 523.
    // 시리얼 OQC 스캔·의뢰의 시리얼 판정 2 오퍼레이션(#68 · 장부 P-101): 523 → 525.
    // OA 제품 검사표 기준 5 오퍼레이션(#89 · 장부 P-102): 525 → 530.
    // OA 제품 검사표 열기·상세·머리·단계·NG 5 오퍼레이션(#89 · 장부 P-102): 530 → 535.
    // OA 제품 검사표 목록·서명·승인·확인·승인 취소 5 오퍼레이션(#89 · 장부 P-102): 525 → 530.
    // 투입 자재 계보 조회 3 오퍼레이션(#166 · 장부 P-107): 540 → 543.
    // 작업 세션 강제 종료 1 오퍼레이션(장부 P-108): 543 → 544.
    // 발주 하나의 입고 진행 1 오퍼레이션(#805 · 장부 P-110): 544 → 545.
    // 입고 단계 칩의 수 1 오퍼레이션(#805 · 장부 P-110): 545 → 546.
    // 입고 줄·출하 줄 현황 2 오퍼레이션(장부 P-119): 546 → 548.
    // 정방향·역방향 목록·사슬 4 오퍼레이션(장부 P-119): 548 → 552.
    // W/O 일자별 실적 1 오퍼레이션(장부 P-122): 552 → 553.
    // 검사기준 작성중 버전 취소 1 오퍼레이션(#198 · 장부 P-128): 553 → 554.
    // 인계 작업 종류·인계작업 알림 설정 4 오퍼레이션(#190 · 장부 P-134): 554 → 558.
    // 단말 작업 수 1 오퍼레이션(#190 · 장부 P-137): 558 → 559.
    // 검사기준 엑셀 올리기 1 오퍼레이션(#199 · 장부 P-140): 559 → 560.
    // 기간별 이력의 투입 줄·포장 줄 2 오퍼레이션(장부 P-151): 560 → 562.
    // PQC 생략 요청·실행 2 오퍼레이션(#212 · 장부 P-152): 562 → 564.
    // 위치 랙 만들기·지우기 2 오퍼레이션(위치 ③b): 564 → 566.
    // 위치 이동 1 오퍼레이션(위치 ⑤): 566 → 567.
    // 위치 품목 제한 조회·바꾸기 2 오퍼레이션: 567 → 569.
    // 적치 규칙 7 오퍼레이션 제거(사용자 결정 2026-10-29): 569 → 562.
    // 검사표 기준 폐기 · 작성 취소 2 오퍼레이션(#214): 562 → 564.
    // 입하 예정 P/O 라인 목록 1 오퍼레이션(#741 · 장부 P-78): 564 → 565.
    // 줄마다 입하 한 건(장부 P-117) · 외자 발주 통관번호 받아오기(장부 P-143) 2 오퍼레이션: 565 → 567.
    // 입하 미배정 목록·배정 후보(장부 P-115) 2 오퍼레이션: 567 → 569.
    // 입하 배정 더하기·빼기(장부 P-115) 2 오퍼레이션: 569 → 571.
    // ERP 받기 표별 상태·지금 읽기(장부 P-81) · ERP 창고(장부 P-147) 3 오퍼레이션: 571 → 574.
    // 입고 기본값(장부 P-150) 1 오퍼레이션: 574 → 575.
    // 검사기준 버전 도면 추가·바꾸기·빼기(omf-all-around#227) 3 오퍼레이션: 575 → 578.
    // 부서 생산 창고 조회·바꾸기(omf-all-around#66) 2 오퍼레이션: 578 → 580.
    // 출고 요청 수정·취소·이력(omf-all-around#66) 3 오퍼레이션: 580 → 583.
    // 생산 창고 예정·부족 조회(omf-all-around#66) 1 오퍼레이션: 583 → 584.
    // 창고·품목별 쓸 수 있는 양(omf-all-around#232) 1 오퍼레이션: 584 → 585.
    // 창고 보충 관리 품목·실행 시각(omf-all-around#230) 6 오퍼레이션: 585 → 591.
    // 창고 보충 직접 요청·잔량 마감(omf-all-around#230) 2 오퍼레이션: 591 → 593.
    // 창고 보충 도착 대기·개별·일괄 수령(omf-all-around#230) 3 오퍼레이션: 593 → 596.
    // 창고 보충 자동 보충 실행 기록(omf-all-around#230) 1 오퍼레이션: 596 → 597.
    // 계획 제안 조회·선택 확정 2 오퍼레이션: 598 → 600.
    // 원인코드 마스터 6 오퍼레이션 삭제(omf-all-around#239): 600 → 594.
    // 대시보드 제품군별 불량 · 설비 상세 2 오퍼레이션 + 상태별 LOT 목록 계약에 옮김 1(omf-all-around#251): 594 → 597.
    // 검사기준 복사 · 검사표 기준 재사용(omf-all-around#255) 2 오퍼레이션: 597 → 599.
    // 검사기준 버전 재사용(omf-all-around#258) 1 오퍼레이션: 599 → 600.
    // 자재 관리 LOT 발행·대기 목록·폐기 4 · 공급사·품목 기본 정보 4 오퍼레이션(피처 005): 600 → 608.
    // 입하 LOT 조회 2·받기·해제·공급사 LOT 3 오퍼레이션(피처 005 S4): 608 → 613.
    // 입하 마감·마감 취소 2 오퍼레이션(피처 005 S5): 613 → 615.
    // IQC 결과 삭제 1 오퍼레이션(피처 005 S8): 615 → 616.
    // IQC 판정 확정·확정 취소 2 오퍼레이션(피처 005 S9): 616 → 618.
    // 자재 관리 LOT 분리·미리 보기 2 오퍼레이션(피처 005 S11): 618 → 620.
    // W-01-16 배정 후보·배정 수정·최종 마감 3 오퍼레이션(피처 005 S12): 623.
    // 생산계획 근무일 판정 1 오퍼레이션: 623 → 624.
    // 제품 LOT OQC 스캔 1 오퍼레이션: 624 → 625.
    // 계획 제안 보완값 재검증 1 오퍼레이션: 625 → 626.
    // 추적 시스템 포장 입고이동 1 오퍼레이션(flowtrack 연동 제안 §3-3): 626 → 627.
    // ERP W/O 감사 기록 조회 1 오퍼레이션: 627 → 628.
    // 추적 시스템 출하 출고 1 오퍼레이션(flowtrack 연동 제안 §3-4): 628 → 629.
    // 추적 시스템 마감 보고 1 오퍼레이션(flowtrack 연동 제안 §3-5): 629 → 630.
    // 분할 LOT 라벨 목록 1 오퍼레이션(피처 008): 630 → 631.
    // 배포 전 자재 소요·단위 환산 1 오퍼레이션: 631 → 632.
    // 적치 대기 LOT 목록·확인·위치 판정 3 오퍼레이션(피처 009): 632 → 635.
    // 적치·임시 적치 2 오퍼레이션(피처 009): 635 → 637. 검사 의뢰 첨부 LOT 연결(omf-all-around#296): 638.
    // LOT 통째 피킹 1 오퍼레이션(피처 010 S2): 638 → 639.
    // OQC 불합격 LOT 교체·출하 관리 코드 2건(피처 010 S4): 639 → 641.
    // 지시서 코드 해석·출하 완료 2건(피처 010 S5): 641 → 643.
    // PDA 적치 기록 1 오퍼레이션(피처 011 · omf-all-around#325): 643 → 644.
    // 단말 다시 사용 1 오퍼레이션(omf-all-around#333): 644 → 645.
    // 출하작업지시 공장 지정 PUT 삭제(피처 012 D-1 · omf-all-around#338): 645 → 644.
    // 생산 LOT 분리 3 오퍼레이션(피처 013 · omf-all-around#303): 644 → 647.
    // PDA 분리 확인 1(피처 013 S3): 647 → 648.
    // 긴급 IQC 생략 요청·실행 2건 삭제(omf-all-around#353): 648 → 646.
    // PQC·OQC 생략 요청·실행 4건 삭제(omf-all-around#353): 646 → 642.
    // 특채 적용 삭제 — 결재 없이 저장 때 바로 적용(omf-all-around#352): 642 → 641.
    // 자재 관리 LOT 공급사·품목·탭·번호 찾기 3(피처 014 · omf-all-around#349): 641 → 644.
    // 출력 전 자재 관리 LOT 수정 1(피처 014 S4): 644 → 645.
    // 자재 관리 LOT 공급사 목록 1(피처 014 S5 · 세 칸): 645 → 646.
    // 검사 기준 승인 1건 삭제: 646 → 645.
    // LOT 목록 둘 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 645 → 647.
    // 번호 풀기 1 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 647 → 648.
    // 자재 기준 정방향 계보 1 — `W-02-13`(피처 015 · omf-all-around#355): 648 → 649.
    // 제품 기준 역방향 계보 1 — `W-02-14`(피처 015 · omf-all-around#355): 649 → 650.
    // 엑셀 내보내기 2 — `W-02-13`·`W-02-14`(피처 015 · omf-all-around#355): 650 → 652.
    // 교대 관리 4 — 등록·상세·수정·중지(omf-all-around#318): 652 → 656.
    // 교대 다시 사용 1(omf-all-around#318): 657.
    // BOM 구성 자재 가용 수량 1(omf-all-around#320): 658.
    // 부서 생산 창고 조회·바꾸기 2건 삭제 — 생산 창고는 창고 유형(사용자 결정 2026-11-25): 658 → 656.
    // 추적 시스템 수량 출고·재고 조회 2 오퍼레이션(flowtrack 연동 제안 §3-5): 656 → 658.
    // 반납 입고 LOT 조회·W/O 로 찾기 3 오퍼레이션(피처 019 · omf-all-around#367): 658 → 661.
    // 반납 입고 받는 위치 조회 1 오퍼레이션(피처 019 T037 · omf-all-around#367): 661 → 662.
    // W/O 최종 마감·미리보기 2 오퍼레이션(피처 017 · omf-all-around#363): 662 → 664.
    // 자재 관리 LOT P/O 목록·라인 목록 2 오퍼레이션(POP P-01-01 · 사용자 2026-11-30): 664 → 666.
    // W/O 출고 LOT·소모 조정 목록·등록·취소 4 오퍼레이션(피처 020 · omf-all-around#370): 666 → 670.
    // 통째 지시서 LOT 집기·집기 취소 2 오퍼레이션(피처 021 · omf-all-around#374): 675 → 677.
    // 반제품 후보 1 오퍼레이션(피처 018 · omf-all-around#365): 679 → 680.
    // 관리자 반제품 투입 확인 1 오퍼레이션(피처 018 · omf-all-around#365): 680 → 681.
    // 반제품 수량 이력·조정 2 오퍼레이션(피처 018 · omf-all-around#365): 681 → 683.
    // 대기 자재 관리 LOT 나누기 1 오퍼레이션(사용자 2026-12-02): 683 → 684.
    // 재고 직접 등록 4 + 직접 등록 LOT 라벨 목록 1 오퍼레이션(omf-all-around#376): 684 → 689.
    // 재고 직접 등록 발주 연결 · 작업지시 연결 2(omf-all-around#383): 689 → 691.
    // 실적 정정 상신 `:request-approval` 1 을 뺐다(실적 정정 POP 전환 · 사용자 2026-12-02): 691 → 690.
    // 출하 단위 6 오퍼레이션을 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 690 → 684.
    // 취급 단위 7 오퍼레이션을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 684 → 677.
    // 배분 목록·배분 포장·포장 이력 3 오퍼레이션을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 677 → 674.
    // 출하 피킹 빼기 `:unpick`(omf-all-around#403): 674 → 675.
    // 검사기준 버전 원본 파일 붙이기·빼기(사용자 결정 2026-12-07): 675 → 677.
    // 자재 투입 취소 `:cancel`(omf-all-around#479): 677 → 678.
    // W/O 작업 기록 `work-log`(POP 작업 이력 · 사용자 결정 2026-12-09): 678 → 679.
    // 검사 기준 준비 상태 `inspection-plans:readiness`(사용자 결정 2026-12-09): 679 → 680.
    // 자동 보충 지금 실행 `:run`(omf-all-around#230 후속): 680 → 681.
    // W/O 자재 넘김 받을 수 있는 W/O `transfer-targets`(사용자 결정 2026-12-10): 681 → 682.
    // 자동 보충 켜고 끄기 `…/auto`(사용자 결정 2026-12-10): 682 → 683.
    // 자동 보충 기록 `…/history`(사용자 결정 2026-12-10): 683 → 684.
    // 0시 자동 배포 켜고 끄기 GET · PUT(사용자 결정 2026-12-10): 684 → 686.
    // 작업 시작 취소 `:cancel-start`(omf-all-around#484): 686 → 687.
    // 이관 예정 확정 `transfer-plans:settle`(C안 · 사용자 결정 2026-12-10): 687 → 688.
    // 퍼지 목록·기록·취소(사용자 결정 2026-12-11): 688 → 691.
    // 소모 조정 한 번에 등록 `close-adjustments:batch`(개편 ④b · 사용자 결정 2026-12-12): 691 → 692.
    // 통관번호 후보 고르기 PUT `purchase-order-lines/{id}/customs-clearance`(#1438 · 사용자 결정 2026-12-14): 692 → 693.
    // 모바일 릴리스 조회·APK 2건(omf-mes-client#2150): 693 → 695.
    // 첨부 연결 LOT 바꾸기 `attachments:relink-lots`(omf-all-around#493): 695 → 696.
    // 재고 직접 등록 엑셀 묶음 검사 `stock-direct-registration-batches:validate`(omf-all-around#495): 696 → 697.
    // 재고 직접 등록 엑셀 묶음 등록 · 상세(omf-all-around#495): 697 → 699.
    // 검사 수동 등록(사용자 결정 2026-12-15): 699 → 700 · 수동 검사 수정 · 취소: 702.
    // POP 설치본 조회·내려받기 2건(사용자 결정 2026-12-15): 702 → 704.
    // 투입 미리 판정(사용자 결정 2026-12-16): 704 → 705.
    // 생산 창고 OQC 스캔 조회(사용자 결정 2026-12-16): 705 → 706.
    // 생산 창고 OQC 판정 저장(사용자 결정 2026-12-16): 706 → 707.
    // ERP W/O 엑셀 업로드 검사 · 등록(사용자 결정 2026-12-17): 707 → 709.
    // ERP 로 보내는 내용 조회(사용자 결정 2026-12-17): 709 → 710.
    // 공장별 ERP 받기 · 보내기 설정 조회 · 저장(사용자 결정 2026-12-17): 710 → 712.
    // 계획 밀기 미리 보기(사용자 결정 2026-12-17): 712 → 713 · 밀기: 714.
    // XRF 재질별 한도 6 오퍼레이션(사용자 결정 2026-12-17): 714 → 720.
    // 대기 IQC 최신 기준 확인 · 적용 2 오퍼레이션(#1587): 720 → 722.
    // 물류 문서 취소 요청 거두기: 722 → 723.
    // 이동 중 재고 — 수령 취소 · 남은 양 처리 · 이동 중 목록 · 하루 합산 수령 전표(사용자 결정 2026-12-21): 723 → 727.
    // 창고 간 수불 목록 · 상세(사용자 결정 2026-12-21): 727 → 729.
    // W/O별 자재 준비 목록 둘 · 요청(사용자 결정 2026-12-21): 729 → 732.
    // 실적 저장 전 초과 확인(사용자 결정 2026-12-21): 732 → 733.
    // 실적 취소(사용자 결정 2026-12-21): 733 → 734.
    // 피킹 봉지 빼기(사용자 결정 2026-12-21): 734 → 735.
    // 품목 OQC 자동 의뢰 지정(#1658 · 사용자 결정 2026-12-21): 735 → 737.
    // 품목-생산라인 연결 목록 GET /mdm/item-production-lines(사용자 결정 2026-12-21): 737 → 738.
    // 품목-생산라인 연결 등록·수정 POST·PUT /mdm/item-production-lines(사용자 결정 2026-12-21): 738 → 740.
    // 품목-생산라인 연결 엑셀 일괄 검사 POST /mdm/item-production-line-imports:validate(사용자 결정 2026-12-21): 740 → 741.
    // 품목-생산라인 연결 엑셀 일괄 등록 POST /mdm/item-production-line-imports(사용자 결정 2026-12-21): 741 → 742.
    // 묶음 라벨 목록 GET /logistics/goods-issue-bundles(사용자 결정 2026-12-23): 742 → 743.
    // 창고 간 수불 전표별 목록 GET /logistics/warehouse-movement-documents(사용자 결정 2026-12-23): 743 → 744.
    // PDA 자재 피킹 출고 취소 POST /logistics/goods-issues/{goodsIssueId}:cancel(사용자 결정 2026-12-25): 744 → 745.
    // 자재별 재고 목록 GET /inventory/material-stocks(사용자 승인 2026-12-25): 745 → 746.
    // 자재를 쓰는 품목 목록 GET /planning/boms:where-used(사용자 승인 2026-12-25): 746 → 747.
    // 생산 창고 OQC 판정 취소 POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel(사용자 결정 2026-12-25): 747 → 748.
    // ERP 하루 묶음에 든 전표 GET /integration/messages/{integrationMessageId}/day-sources(사용자 결정 2026-12-25): 748 → 749.
    // 교환품 후보 GET /logistics/inbound-lots/{inboundLotId}/replacement-candidates(사용자 결정 2026-12-25): 749 → 750.
    // 교환품 표시 수정 PUT /logistics/inbound-lots/{inboundLotId}/replacements(사용자 결정 2026-12-25): 750 → 751.
    // 공장간 교환품 후보 · 표시 수정 /logistics/stock-transfers/{stockTransferId}/replacement-candidates · /replacements(사용자 결정 2026-12-25): 751 → 753.
    // 불합격 처리 이력 GET /quality/incoming-rejections(사용자 결정 2026-12-25): 753 → 754.
    // 불합격 처리 이력 상세 GET /quality/incoming-rejections/{nonconformanceId}(사용자 결정 2026-12-25): 754 → 755.
    // ERP 에 안 올린 반품 · 반송 GET /integration/erp-unsent-returns(사용자 결정 2026-12-25): 755 → 756.
    // 창고 PDA 보류 등록 취소 POST /quality/lot-holds/{lotHoldId}:cancel(사용자 결정 2026-12-25): 756 → 757.
    // 생산 창고 OQC 에서 가져올 LOT GET /quality/lot-oqc-inspections:refill-candidates(사용자 결정 2026-12-25): 757 → 758.
    // 반품 · 폐기 PDA 반출 확정 `:scan-post` · 확정 전 공급사 반품 취소 `:cancel-registered`(사용자 결정 2026-12-25): 758 → 760.
    // 받기 전 재고 이동 반출 취소 POST /logistics/stock-transfers/{stockTransferId}:cancel(사용자 결정 2026-12-25): 760 → 761.
    // 금형 확인 POST /production/work-sessions/{workSessionId}:confirm-mold(사용자 결정 2026-12-26): 761 → 762.
    // 품목 단위 피킹 POST /logistics/picking-orders/{pickingOrderId}:pick-item(사용자 결정 2026-12-26): 762 → 763.
    // 품목의 생산 창고 POST /mdm/item-production-warehouses:assign(사용자 결정 2026-12-26): 763 → 764.
    // 수불 줄 목록 GET /inventory/transaction-lines(사용자 승인 2026-12-26): 764 → 765.
    // 위치별 재고 목록 GET /inventory/location-stocks(사용자 승인 2026-12-26): 765 → 766.
    // 위치별 재고 화면의 구역 · 랙 목록 GET /inventory/location-stock-zones(사용자 승인 2026-12-26): 766 → 767.
    // 라벨 발행 대상 목록 GET /app/tool-label-targets · location-label-targets · location-label-zones(사용자 승인 2026-12-26): 767 → 770.
    // 출고 LOT 라벨 통합 목록 GET /logistics/print-labels(사용자 승인 2026-12-26): 770 → 771.
    // 품목명·규격 묶음 조회 GET /mdm/item-texts(사용자 결정 2026-12-26): 771 → 772.
    // 여러 W/O 의 배포 전 자재 소요 1(사용자 결정 2026-12-26): 772 → 773.
    // POP 의 W/O 상태 확인 1(사용자 승인 2026-12-27): 773 → 774.
    // 메뉴 배지 건수 1(사용자 승인 2026-12-27): 774 → 775.
    // 화면 오류 · 느린 요청 기록 1(사용자 승인 2026-12-27): 775 → 776.
    // 공급사·품목 기본 정보(W-06-25) 4 를 없앴다(사용자 결정 2026-11-25): 776 → 772.
    // 보충으로 들어올 수량 · 재고가 있는 위치 2(사용자 승인 2026-12-27): 772 → 774.
    // 입하 예정(ASN) 조회 3 제거(사용자 결정 2026-12-27): 774 → 771.
    // 옛 알림 구독 조회·저장과 미리보기 3 제거(사용자 결정 2026-12-27): 771 → 768.
    // 공정 인계 3 제거(사용자 결정 2026-12-28): 768 → 765.
    // 전표 LOT 줄 목록 GET /logistics/document-progress/lines(사용자 승인 2026-12-28): 765 → 766.
    // 만드는 순서 바꾸기 POST /planning/production-plans:reorder(사용자 승인 2026-12-29): 766 → 767.
    // 라인 예상 시각 GET /planning/line-schedules(사용자 승인 2026-12-29): 767 → 768.
    // LOT 크기 바꾸기 POST /production/work-orders/{workOrderId}/lots:resize(사용자 승인 2026-12-29): 768 → 769.
    // 사출 필요량 표 GET /planning/part-requirements(사용자 승인 2026-12-29): 769 → 770.
    // P/O 없는 수량 확인 POST /logistics/inbound-lots/{inboundLotId}:confirm-unallocated(사용자 승인 2026-12-29): 770 → 771.
    // 사출기 나눠 맡기기 POST /planning/part-requirements:distribute(사용자 승인 2026-12-29): 771 → 772.
    // 입하 예정 남은 품목 합계 GET /logistics/purchase-order-lines:remaining-items(사용자 승인 2026-12-30): 773 → 774.
    // 적치 여러 LOT POST /logistics/putaway-pending-lots:putaway(사용자 승인 2026-12-30): 774 → 775.
    // 피킹 단위 조회 · 등록 2(사용자 승인 2026-12-30): 775 → 777.
    // 피킹 대차 조회 1(사용자 승인 2026-12-31): 777 → 778.
    // 피킹 대차 마감 · 출고 2(사용자 승인 2026-12-31): 778 → 780.
    // 창고 입출고 내역 2(사용자 승인 2026-12-31): 780 → 782.
    // PDA 가 고른 구역 저장 1(사용자 승인 2026-12-31): 782 → 783.
    // PDA 실재고 부족 기록 · 취소 2(사용자 승인 2027-01-01): 783 → 785.
    // 실재고 부족 기록 목록 1(사용자 승인 2027-01-01): 785 → 786.
    // PDA 가 스캔한 것 저장 1(사용자 승인 2027-01-01): 786 → 787.
    // 생산창고 입고 스캔 조회 1(사용자 승인 2027-01-02): 787 → 788.
    expect(registry.size).toBe(788);
    expect(implemented).toBeLessThanOrEqual(registry.size);
  });
});

describe('운영 이미지 불변식', () => {
  it('runtime 스테이지가 contracts 를 담는다 — 검증기가 런타임에 읽는다', () => {
    const dockerfile = readFileSync(join(SRC, '../Dockerfile'), 'utf8');
    const runtime = dockerfile.slice(dockerfile.indexOf('FROM base AS runtime'));

    // 계약을 이미지에서 빼면 부팅이 「계약 파일이 없다」로 죽는다. 그 사고를 배포가
    // 아니라 여기서 잡는다 — build 스테이지에만 있고 runtime 에 없던 것이 실제 상태였다.
    expect(runtime).toMatch(/^COPY contracts \.\/contracts$/m);
  });

  it('runtime 스테이지가 첨부 저장 경로를 USER node 전에 node 소유로 만든다 — 빈 이름 있는 볼륨이 이 소유권을 복사해 간다', () => {
    const dockerfile = readFileSync(join(SRC, '../Dockerfile'), 'utf8');
    const runtime = dockerfile.slice(dockerfile.indexOf('FROM base AS runtime'));
    const created = runtime.search(/^RUN install -d -o node -g node -m 0700 \/var\/lib\/omf-mes\/attachments$/m);

    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(runtime.search(/^USER node$/m));
  });

  it('x-api 가 attachments 볼륨을 ATTACHMENT_STORAGE_ROOT 와 같은 경로에 건다 — api-blue·api-green 이 같은 볼륨을 본다', () => {
    const compose = readFileSync(join(SRC, '../docker-compose.prod.yml'), 'utf8');
    const api = compose.slice(compose.indexOf('x-api: &api'), compose.indexOf('\nservices:'));

    expect(compose).toMatch(/^x-attachment-root: &attachment-root \/var\/lib\/omf-mes\/attachments$/m);
    expect(api).toMatch(/^ {4}ATTACHMENT_STORAGE_ROOT: \*attachment-root$/m);
    expect(api).toMatch(/^ {6}source: attachments\n {6}target: \*attachment-root$/m);
    expect(compose.slice(compose.lastIndexOf('\nvolumes:'))).toMatch(/^ {2}attachments:$/m);
    expect(compose).toMatch(/^ {2}api-blue:\n {4}<<: \*api$/m);
    expect(compose).toMatch(/^ {2}api-green:\n {4}<<: \*api$/m);
  });
});
