/**
 * 계약 `ErrorItem.code` 설명이 열거한 값. 그 설명이 「등」으로 끝나므로 **닫힌 집합이 아니다** —
 * 도메인이 새 코드를 쓸 수 있고, 그때 이 표에 더한다.
 *
 * ⛔ `STATE_LOCKED` 계열과 저장 충돌(409)은 다르다 — 앞의 것은 재로드해도 풀리지 않고
 * 뒤의 것은 재로드로 풀린다. 근거: 공유계약 G-1.
 */
export const ERROR_CODE = {
  REQUIRED: 'REQUIRED',
  RANGE: 'RANGE',
  // 계약이 이름 붙인 값은 아니다(설명이 「등」으로 열어 두었다). 형식 위반 —
  // 타입·enum·format·pattern — 을 하나로 모은다. 화면은 field 와 message 로 읽는다.
  INVALID: 'INVALID',
  PAIR: 'PAIR',
  UNIQUE_VIOLATION: 'UNIQUE_VIOLATION',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  STATE_LOCKED: 'STATE_LOCKED',
  LOT_WAITING: 'LOT_WAITING',
  LOT_VOIDED: 'LOT_VOIDED',
  ITEM_TYPE_NOT_ALLOWED: 'ITEM_TYPE_NOT_ALLOWED',
  LOT_IN_OTHER_WAREHOUSE: 'LOT_IN_OTHER_WAREHOUSE',
  LOT_NO_STOCK: 'LOT_NO_STOCK',
  // 계약이 이름 붙인 값은 아니다. STATE_LOCKED 와 «반드시» 갈려야 한다 — 이쪽은
  // 재로드하면 풀리는 저장 충돌이고 저쪽은 안 풀린다(공유계약 G-1).
  STALE_VERSION: 'STALE_VERSION',
  // 계약이 이름 붙인 값이다 — 「관리 권한 보유자가 0명이 되는 저장」(W-CO-02 §8-6).
  LAST_ADMIN: 'LAST_ADMIN',
  // 계약이 이름 붙인 값이다 — 「라인이 1건 이상이어야 한다」(Routing Rev 확정).
  LINE_REQUIRED: 'LINE_REQUIRED',
  // 계약이 이름 붙인 값이다 — 「실패한 메시지만 재처리할 수 있다」(연계 메시지 재처리).
  NOT_RETRYABLE: 'NOT_RETRYABLE',
  NOT_YOUR_TURN: 'NOT_YOUR_TURN',
  ROUTE_NOT_FOUND: 'ROUTE_NOT_FOUND',
  ROUTE_AMBIGUOUS: 'ROUTE_AMBIGUOUS',
  APPROVER_TYPE_NOT_SUPPORTED: 'APPROVER_TYPE_NOT_SUPPORTED',
  // 계약이 이름을 안 준 자리다 — 「진행 중인 승인 요청이 이미 있으면 400 이다」(4 오퍼레이션에
  // 같은 문장). `APPROVAL_REQUIRED`(승인을 «올려라»)와 «반드시» 갈려야 한다 — 이쪽은
  // 「기다려라」다. 이름의 근거: plan-api.md §5.4.
  APPROVAL_IN_PROGRESS: 'APPROVAL_IN_PROGRESS',
  // 계약이 이름을 안 준 자리다 — `POST /logistics/goods-issues/{goodsIssueId}:post` 「승인이
  // 필요한 전표는 승인이 끝나기 전에는 400 이다」가 자리만 세웠다(grep 실측: `contracts/*.json`
  // 에 이 문자열 0건). `APPROVAL_IN_PROGRESS`(기다려라)와 «반드시» 갈려야 한다 — 이쪽은
  // 승인을 «올려라»다(반려는 진행 중이 아니고 다시 상신해야 한다 — 공유계약 J-6).
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  // 계약이 이 자리(P/O 라인 치환)에 코드를 안 줬으나 같은 뜻의 이름을 다른 자리에서 이미
  // 지었다 — `CD-…-CANCEL-BLOCKED-REASON` 「후속 문서가 있다」. 다형 취소(I-5)가 조회의
  // 사유와 실행 오류에 같은 문자열을 쓴다(plan-api.md §5.4).
  SUCCESSOR_EXISTS: 'SUCCESSOR_EXISTS',
  // 「지정 품목만 받기」를 켠 위치에 지정 밖 품목이 들어온다(피처 009 · omf-all-around#294) — 재고 코어가 모든 경로에서 낸다.
  LOCATION_ITEM_RESTRICTED: 'LOCATION_ITEM_RESTRICTED',
  // 계약이 이 자리(입하 등록의 P/O 귀속)에 코드를 안 줬다 — `ck_po_line_received`
  // (`received_qty <= ordered_qty + tolerance_over_qty`)를 손으로 앞당겨 막는 이름이다.
  // ⛔ `RANGE`(발주를 이미 받은 양보다 «적게» 고친다 — 반대 방향)와 갈린다. I-3.md §1-5.
  QTY_EXCEEDS_ORDERED: 'QTY_EXCEEDS_ORDERED',
  // 재생재가 신재 필요량의 % 를 넘는다(사용자 결정 2026-12-16) — 피킹 409 와 같은 이름을 투입 400 의 칸 오류에도 쓴다.
  REGRIND_OVER_LIMIT: 'REGRIND_OVER_LIMIT',
  // 계약 생산계획 등록·수정·확정의 400 설명이 이름을 준다 — 등록·수정·확정이 「확정 계획량 + 작성 수량 ≤ ERP W/O 수량」을 넘길 때(`plan-quantity.ts`).
  // `QTY_EXCEEDS_ORDERED`(P/O 입하)와 도메인이 달라 갈라 둔다.
  PLAN_QTY_EXCEEDS_ORDER: 'PLAN_QTY_EXCEEDS_ORDER',
  // 계약 생산계획 등록·수정·확정과 계획 제안 확정의 400 설명이 이름을 준다 — 작성중 계획의 BOM 이 품목의 지금 ERP 기본 BOM 이 아닐 때(`master-choice.ts`).
  BOM_NOT_DEFAULT: 'BOM_NOT_DEFAULT',
  // 계약이 이름을 안 준 자리다(grep 실측: `contracts/*.json` 에 이 문자열 0건) —
  // `contracts/logistics-01자재창고.json:6803` 이 「역처리가 재고 잔액을 음수로 만들면
  // 400 이다」로 자리만 세웠고 `plan-api.md` §5.4(1061행)가 S06 에 배정하며 이름을 지었다.
  // 첫 사용처는 I-4 `:post`(잔액 0행·부족 둘 다) — I-5 의 `posting.reverse()` 가 같은
  // 문자열을 쓴다(plan.md §5 규칙 6).
  NEGATIVE_BALANCE: 'NEGATIVE_BALANCE',
  // 아래 셋은 계약 `contracts/logistics-01자재창고.json` `CD-CANCEL-BLOCKED-REASON` enum 5값
  // 중 `SUCCESSOR_EXISTS`·`STATE_LOCKED` 를 뺀 나머지다 — 다형 취소(I-5)가 조회의 「취소 불가
  // 사유」와 실행 오류에 같은 문자열을 쓴다(plan-api.md §5.4).
  // ⚠ 이 PR 은 이름만 예약한다 — 사용처는 I-5 PR ②·④·⑤ 다.
  //
  // 두 번째 `:cancel` — 대상 문서 상태가 이미 `CANCELLED` 다.
  ALREADY_CANCELLED: 'ALREADY_CANCELLED',
  // `CANCEL_REQUESTED` 인데 다시 취소를 요청했다. ⛔ 봉투는 **400** 이다 — 409 는 S22
  // `:confirm` 자리뿐이다(plan-api.md §5.4 · plan.md §5 규칙 6 · I-5 R-9).
  CANCEL_IN_PROGRESS: 'CANCEL_IN_PROGRESS',
  // 취소 실행 경로가 있는 것은 입하·입고·출고 3종뿐이고, 나머지 6종이 이 코드로 걸린다.
  TYPE_NOT_CANCELABLE: 'TYPE_NOT_CANCELABLE',
  // 실사 상세 `closeBlockedReasonCode`와 `:close` 실패가 같은 어휘를 쓴다.
  // 완료된 실사 · 미실사 잔여 · 차이 미조정을 화면이 각각 다르게 안내한다(통보 275).
  ALREADY_CLOSED: 'ALREADY_CLOSED',
  COUNT_REMAINING: 'COUNT_REMAINING',
  VARIANCE_UNADJUSTED: 'VARIANCE_UNADJUSTED',
  // 계약이 이름 붙인 값이다 — `ProductionConflictResponse.code` enum 5값 중 하나이고
  // W/O 마감이 열린 세션(`ended_at IS NULL`)을 만났을 때 **409** 로 낸다(I-6.md §5-5).
  // ⚠ 이 PR 은 이름만 예약한다 — 사용처는 I-6 PR ⑥b 다.
  OPEN_SESSION_EXISTS: 'OPEN_SESSION_EXISTS',
  // 아래 둘은 계약이 이름을 안 준 자리다 — W/O `:close` 본문 검증 4규칙 중 잔량 처분 두 줄
  // (⌜미달인데 remainderDispositionCode 가 없다 → 400⌝ · ⌜정상·초과인데 있다 → 400⌝).
  // `REQUIRED`/`INVALID` 로 뭉치면 화면(`W-02-05`)이 「처분을 고르라」와 「처분을 지우라」를
  // 같은 코드로 받아 문구를 못 가른다 — 사유 칸(`reasonCode`)이 같은 화면에 나란히 서서
  // 그 둘은 `REQUIRED`/`INVALID` 를 쓰기 때문이다. I-6.md §1-6.
  REMAINDER_DISPOSITION_REQUIRED: 'REMAINDER_DISPOSITION_REQUIRED',
  REMAINDER_DISPOSITION_NOT_ALLOWED: 'REMAINDER_DISPOSITION_NOT_ALLOWED',
  // 결재 알림(`APPROVAL_ACTION_REQUIRED`)은 그 차례 결재자에게 가서 수신자 목록이 없다 — 보내면 400.
  // `INVALID`(중복·없는·중지 사용자)와 갈라야 화면이 「목록을 비워라」를 따로 말한다(장부 P-92).
  RECIPIENTS_NOT_ALLOWED: 'RECIPIENTS_NOT_ALLOWED',
  // 인계 작업 알림 담당자는 최대 5명이다(omf-all-around#190 · 장부 P-134). `INVALID` 와 갈라야 화면이
  // 「한도를 넘었다」를 따로 말한다.
  RECIPIENT_LIMIT: 'RECIPIENT_LIMIT',
  // 단말의 창고가 단말 공장의 것이 아니다(omf-all-around#190 · 장부 P-136). `INVALID`(없는·사용 중지 창고)와 갈라
  // 화면이 「공장을 먼저 맞추라」를 따로 말한다.
  PLANT_MISMATCH: 'PLANT_MISMATCH',
  // 계획 기반 출고 요청(피처 003 · omf-all-around#66). 배포 400 의 빠진 기준정보 셋 — 화면이 사유마다 고칠
  // 자리(라인 부서 · 생산창고 · 라인 생산 현장)로 바로 보낸다.
  LINE_DEPARTMENT_MISSING: 'LINE_DEPARTMENT_MISSING',
  PRODUCTION_WAREHOUSE_MISSING: 'PRODUCTION_WAREHOUSE_MISSING',
  PRODUCTION_FLOOR_LOCATION_MISSING: 'PRODUCTION_FLOOR_LOCATION_MISSING',
  // 새 요청이 생산 창고의 쓸 수 있는 양(가용 − 출고 예정)을 넘는다(409 · 긴급 대응·부족 보충만 확인 뒤 진행).
  PLANNED_STOCK_CONFLICT: 'PLANNED_STOCK_CONFLICT',
  // 창고 보충 요청 — 화면에서 본 것보다 많은 양이 이미 그 생산 창고로 오고 있다(409 · 다시 확인받는다).
  ALREADY_REQUESTED: 'ALREADY_REQUESTED',
  // W/O 배포 — BOM 단위와 재고 단위가 다른 자재를 확인하지 않았거나, 환산이 없는데 비율을 넣지 않았다(400 · field 가 자재를 가리킨다).
  MATERIAL_UOM_CONFIRMATION_REQUIRED: 'MATERIAL_UOM_CONFIRMATION_REQUIRED',
  // 출고 작업일을 휴일로 바꾸려면 확인(acknowledgeHoliday)이 필요하다(422).
  HOLIDAY_ACK_REQUIRED: 'HOLIDAY_ACK_REQUIRED',
  // LOT 추적 내보내기 — 「LOT 계보」 시트가 줄 상한을 넘어 파일을 만들지 않는다(422 · 피처 015 contracts §5).
  TRACE_EXPORT_TOO_LARGE: 'TRACE_EXPORT_TOO_LARGE',
  // 자동 보충 지금 실행 — 같은 생산 창고의 실행(정해진 시각·다른 지금 실행)이 돌고 있다(409 · 끝난 뒤 다시 누르면 된다).
  REPLENISHMENT_RUNNING: 'REPLENISHMENT_RUNNING',
  // 자동 보충을 「오늘부터」 켜려는데 오늘 실행 시각이 이미 지났다(409 · 「지금 한 번 실행하고 내일부터」나 「내일부터」를 고른다).
  REPLENISHMENT_RUN_TIME_PASSED: 'REPLENISHMENT_RUN_TIME_PASSED',
  MOBILE_RELEASE_NOT_FOUND: 'MOBILE_RELEASE_NOT_FOUND',
  POP_RELEASE_NOT_FOUND: 'POP_RELEASE_NOT_FOUND',
  // 단말 401 의 까닭 — 「로그인이 필요합니다」 하나로는 현장이 할 일을 모른다(사용자 결정 2026-12-16).
  //   토큰을 다른 기기에서 다시 받았다(이 기기 등록이 풀렸다) · 단말을 사용 중지했다 · POP 이 없는 설비로 물었다.
  TERMINAL_TOKEN_REISSUED: 'TERMINAL_TOKEN_REISSUED',
  TERMINAL_INACTIVE: 'TERMINAL_INACTIVE',
  TERMINAL_EQUIPMENT_STALE: 'TERMINAL_EQUIPMENT_STALE',
  // 단말이 고른 작업 창고(X-Warehouse-Id)가 그 단말에 지정된 창고가 아니다(403) — 화면이 단말 정보를 다시 읽고 창고를 다시 고르게 한다.
  TERMINAL_WAREHOUSE_NOT_ASSIGNED: 'TERMINAL_WAREHOUSE_NOT_ASSIGNED',
} as const;

/** 계약에 없는 응답이라 봉투만 맞춰 내보내는 자리. 근거: 계약에 5xx 정의가 없다. */
export const INTERNAL_ERROR_CODE = 'INTERNAL_ERROR';
