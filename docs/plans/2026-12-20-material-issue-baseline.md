# 출고 공통화 1단계: 동작·잠금·트랜잭션 기준

범위: 일반 즉시 확정, 등록 후 확정, LOT 통째 완료. 후속 공통화가 보존할 현재 구현의 기준이며, 바람직한 새 정책의 명세가 아니다.

## 경로별 동작

| 항목 | 일반 즉시 확정 | 등록 후 확정 | LOT 통째 완료 |
| --- | --- | --- | --- |
| 입력 | GoodsIssueCreate, postImmediately=true | 기존 goodsIssueId, If-Match, 업무일·발생시각 | 지시서 ID, preview token, 업무일·발생시각, 미피킹 확인 |
| 응답 | 201 상세·ETag | 200 GoodsIssue 헤더 | 200 pickingOrder·goodsIssueId·goodsIssueNo |
| 채번 | tx 밖에서 출고번호 채번 | 기존 번호 | tx 밖에서 출고번호 채번 |
| 전표 생성 | 헤더 REGISTERED + 라인 INSERT | 생성하지 않음 | 서버가 피킹 라인으로 REGISTERED 전표·라인 생성 |
| 승인 | assertApproved 호출; 신규 전표에 요청이 없으면 통과 | assertApproved 호출 | 이 경로에 승인 호출 없음 |
| 선행 검사 | 생성 검증, 통째 지시서 거절, 잔여 피킹량 | 버전·상태·승인, 잔여 피킹량 | 지시서 열림·완료 여부, token·blocker, 미피킹 확인 |
| 원장·품질 | postIssue 공통 검사·원장 | 동일 | 동일 + 완료 미리보기 사전 검사 |
| 전표 버전 | 1 유지 | 확정 시 +1 | 신규 출고전표 1, 지시서 완료 버전은 별도 증가 |
| 분할 | PICKING_ORDER 원천은 splitPartial=true | 동일 | splitPartial=false, splitPickedRows=true |
| 후속 처리 | POSTED 저장 후 followUpIssue | 동일 | 동일 후 지시서 완료 정보 저장 |
| 단말 작업 감사 | 생성 끝에 GOODS_ISSUE CREATE | 별도 recordTerminalWorkerAudit 호출 없음 | GOODS_ISSUE CREATE 및 PICKING_ORDER COMPLETE |
| 커밋 후 | 응답 매핑 | 응답 매핑 | 재피킹 후 지시서 상세 조회 |

일반 웹 계정 경로에는 단말 감사가 없을 수 있다. 일반 :post에 단말 감사가 없다는 현재 사실을, 공통 함수에서 무조건 이벤트를 더하는 근거로 쓰지 않는다. 감사 정책 보완은 별도 변경으로 분리한다.

## 트랜잭션과 불변식

- 각 진입 서비스가 tx를 소유한다. 채번은 밖이며, 전표·라인·피킹 소진·분할·원장·POSTED·기출고 가산·원천 닫힘은 안이다.
- postIssue → POSTED 저장 → followUpIssue 순서가 필수다. 누적 출고량 조회에 이번 출고가 포함되어야 한다.
- 일반 부분 출고는 지시서를 열어 둔다. 통째 요청은 초과 출고를 허용한다.
- 직접 불출에는 원장 to가 없고 LOCATION 이동에는 to가 있다. 피킹 방식과 목적지 방식은 독립이다.
- 멱등 처리는 컨트롤러에서 감싼다. 서비스 내부 별도 tx 추가는 원자성을 깨뜨린다. 통째 미피킹 완료의 SAVEPOINT와 커밋 후 재피킹 위치를 보존한다.

## 명시적 잠금 순서

| 경로 | 순서 |
| --- | --- |
| 일반 즉시 확정 | 전표·라인 INSERT(FK 잠금 포함) → 피킹 라인 ID순 FOR NO KEY UPDATE → LOT ID순 FOR KEY SHARE → 잔액 키 정렬 FOR UPDATE → 분할 가족 정렬 advisory lock → 분할·원장·원천 UPDATE |
| 등록 후 확정 | 출고 헤더 FOR UPDATE → 상태·승인 → 피킹 라인 ID순 FOR NO KEY UPDATE → LOT → 잔액 → 분할 가족 → 원장·원천 UPDATE |
| 통째 PICKED 완료 | 피킹 지시 헤더 FOR UPDATE → 집은 LOT ID순 FOR KEY SHARE → 미리보기 검사 → 전표 생성 → 공통 LOT 재잠금 → 잔액 → 원장·원천 UPDATE |
| 통째 UNPICKED 완료 | 지시 헤더 → 미리보기·token → 후보 LOT 잠금 → SAVEPOINT → LOT 집기·잔액 잠금 → 전표 생성 → 공통 LOT·잔액 재잠금 → 원장·원천 UPDATE |
| 품질 보류·판정 | LOT ID순 FOR UPDATE → 상태·보류 쓰기. 출고의 KEY SHARE와 충돌하며 tx 종료까지 기다림 |
| 출고 취소 | 출고 헤더 FOR UPDATE → 버전·상태·승인·취소 가능 여부 재검사 → 기존 원장 reverse → 취소 기록 |

명시적 SQL 외에 INSERT FK와 UPDATE의 암묵적 잠금도 있다. 특히 피킹 라인의 NO KEY UPDATE를 FOR UPDATE로 바꾸면 이미 보유한 FK KEY SHARE 승격에 따른 교착 위험이 있다.

일반·통째 출고의 정상 진입은 일반 생성 시 whole_lot 지시서를 거절하여 분리된다. 단, 이 검사와 원천 헤더 변경 전체를 이번 테스트가 증명하는 것은 아니다. 헤더/라인/LOT 순서를 단일 순서로 바꾸려면 피킹·취소까지 포함한 별도 동시성 검증이 필요하다.

## 취소·ERP 연결과 별도 검토 항목

- 취소 구현: document-cancel.service.ts의 lockDocument, document-cancel-execute.service.ts의 reverseLedger, cancel-eligibility.service.ts의 후속 문서 판정. 직접 불출 수령이 있으면 취소를 제한한다.
- 취소는 별도 원장 reverse 경로다. 공통 확정 함수에 포함하지 않는다. 현재 취소 실행은 followUpIssue의 대칭 함수를 호출하지 않는다. 기출고·피킹 수량·완료 기록의 취소 후 복원 의미는 후속 별도 검토 항목이며, 검증 없이 정상 복원된다고 가정하지 않는다.
- 일반 출고의 sendToErp는 저장하지 않고 GoodsIssue 응답의 erpMessageQueued는 항상 false다. 단, 이 응답은 송신 대기열 부재를 뜻하지 않는다. 원장 post/reverse의 enqueueStockSend가 같은 tx 안에서 기타출고·창고 간 이동의 대기열을 생성한다. otherIssueBuilder는 신규 W/O 피킹 출고를 최종 마감 소비 송신으로 넘기며, 기존 출고별 송신 W/O는 그 방식을 유지한다.
- erp-send-goods-issue E2E는 수주 기반 출하 송신 builder 중심이다. 이 테스트만으로 W/O 자재 출고 송신을 보장하지 않는다.
- 취소 교차의 근거: 같은 전표 헤더 잠금으로 :post와 취소가 직렬화된다. 보류 교차 및 통째 동시 완료는 실제 PG 테스트 대상이다. 취소/일반/통째의 모든 조합에 대한 실행 검증은 아직 하지 않았다.
- 후속 취소 회귀 후보: logistics-document-progress E2E와 document-progress 단위 테스트. ERP 후보: erp-send-goods-issue의 PostgreSQL builder 테스트와 테스트 중계 DB에 한정한 선택 실행.

## 이번 보강 테스트

1. 일반 두 경로: 버전 1 유지 / 확정 시 2 증가, 새 멱등키로 재확정해도 거절하고 기출고는 100 한 번만 반영.
2. 세 경로: 원장과 요청 가산 후 picking-issue 상태 전이에서 의도적으로 실패시켜 원장·분할·재고·전표 상태·기출고·원천 상태 복구 확인.
3. 통째 미피킹 완료 실패: 자동 피킹 라인과 완료 메타데이터도 복구하며 COMPLETE 감사 이벤트가 남지 않음.
4. 통째 정상 완료: GOODS_ISSUE CREATE와 PICKING_ORDER COMPLETE 단말 감사가 각각 한 번 기록됨.

실패 주입은 테스트에서 DocumentStateService.assertTransition의 picking-issue만 일시적으로 실패시키고 finally에서 복구한다. 실제 DB 트랜잭션을 실행하며 프로덕션 코드에 테스트 플래그나 장애 분기를 추가하지 않는다.

## 실행 결과

- 전용 로컬 복제 DB omf_issue_baseline_test에서 4개 E2E 스위트 66개 통과: logistics-picking-issue, whole-lot-complete, whole-lot-complete-race, whole-lot-complete-hold-race. 신규 사례 5개 포함.
- goods-issue/picking/document-progress 단위 테스트 15개 스위트 183개 통과.
- 전체 TypeScript 검사, 변경 테스트 파일 ESLint, git diff --check 통과.
- 의도적으로 주입한 500 오류는 롤백 검증의 예상 결과다. 실제 업무 로직은 이번 단계에서 변경하지 않았다.
- 취소 교차 전체 조합과 실제 ERP 송신은 실행하지 않았다. 위 명시한 테스트와 코드 조사 범위만 검증 완료로 본다.

## 4단계 연결 후 변경 사항

통째 완료도 공통 finalizeIssue를 통해 원장 → POSTED → 원천 갱신을 수행한다. 기존 지시서·LOT 잠금과 전표 생성 이후, 공통 함수에서 피킹 라인 FOR NO KEY UPDATE 잔량 검사를 거친다. 통째 경로의 분할 정책·완료 전용 처리는 유지한다. 원래 표는 리팩터링 전 기준이며, 현재 차이는 이 절을 함께 참조한다.
