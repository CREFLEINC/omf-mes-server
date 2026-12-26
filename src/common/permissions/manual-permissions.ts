/**
 * 요구서 §3 이 짝지어 주지 않은 자리. **각 줄에 근거를 적는다.**
 *
 * §3 은 화면 «액션»을 적으므로 상세 조회·하위 자원·상태 전이가 빠진다. 그 자리를 여기
 * 채우되, 「그 화면이 그 자원의 마스터를 소유한다」가 근거일 때만 적는다 —
 * 지어내면 그것이 사실상의 인가 정책이 된다.
 *
 * ⛔ 도출표(`derived-permissions.ts`)와 겹치면 검사가 막는다. 겹치는 것은 도출이
 * 이미 답을 준 자리라 여기 있을 이유가 없다.
 */
export const MANUAL_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  // W-CO-03 §5-5: 목록 항목 클릭 시 자동 읽음 처리.
  'POST /app/notifications/{notificationId}:read': ['W-CO-03'],
  // `W-06-06` 공통코드·조직·작업자 마스터(다국어) — 그 화면이 이 넷의 마스터를 소유한다.
  // §3 이 목록·등록만 적고 상세·수정·활성 전이를 안 적었다.
  'PUT /mdm/code-groups/{codeGroupId}': ['W-06-06'],
  'POST /mdm/code-groups/{codeGroupId}:activate': ['W-06-06'],
  'POST /mdm/code-groups/{codeGroupId}:deactivate': ['W-06-06'],
  'PUT /mdm/code-values/{codeValueId}': ['W-06-06'],
  'POST /mdm/code-values/{codeValueId}:activate': ['W-06-06'],
  'POST /mdm/code-values/{codeValueId}:deactivate': ['W-06-06'],
  'POST /mdm/departments': ['W-06-06'],
  'PUT /mdm/departments/{departmentId}': ['W-06-06'],
  'POST /mdm/departments/{departmentId}:activate': ['W-06-06'],
  'POST /mdm/departments/{departmentId}:deactivate': ['W-06-06'],
  'PUT /mdm/workers/{workerId}/qualifications': ['W-06-06'],
  // 공장 근무일 설정(W-CO-15) — 운영 정책 표에서 `WEEKLY_WORKING_DAYS` 하나만 읽고 쓴다. 다른 코드는 서비스가
  // 막는다(`assertWritable`)(omf-all-around#66). 생산 창고 보충(W-02-12 · 피처 004)도 같은 방식으로
  // `REPLENISHMENT_RUN_TIME`(공장 기본 실행 시각) 하나만 읽고 쓴다.
  'GET /app/operation-policies/effective': ['W-CO-15', 'W-02-12'],
  'GET /app/operation-policies/{operationPolicyId}': ['W-CO-15', 'W-02-12'],
  'POST /app/operation-policies': ['W-CO-15', 'W-02-12'],
  'PUT /app/operation-policies/{operationPolicyId}': ['W-CO-15', 'W-02-12'],
  // 출고 요청 현황(W-02-11 · 피처 003 · omf-all-around#66) — 이 화면이 요청을 고치고 취소하고 이력을 본다.
  'PUT /logistics/material-issue-requests/{materialIssueRequestId}': ['W-02-11'],
  // 창고 보충 요청(W-02-12 · 피처 004)도 같은 경로로 취소한다 — 어느 화면 몫인지는 서비스가 요청 유형으로 가른다.
  'POST /logistics/material-issue-requests/{materialIssueRequestId}:cancel': ['W-02-11', 'W-02-12'],
  // 이력도 취소처럼 W-02-12(창고 보충 요청 상세의 이력·닫은 사람 — FR-037)가 함께 들어오고 서비스가 유형으로 가른다.
  'GET /logistics/material-issue-requests/{materialIssueRequestId}/history': ['W-02-11', 'W-02-12'],
  // 생산 창고 예정·부족 — 부족 탭(W-02-11)과 보충 요청(W-02-10)이 같은 값을 본다. 생산 창고 보충(W-02-12 · 피처 004)의
  // 「생산 창고 쓸 수 있는 양」·「자재 창고 남은 수량」도 이 값이다(FR-037).
  'GET /logistics/material-issue-requests/planned-stock': ['W-02-10', 'W-02-11', 'W-02-12'],
  // 생산 창고 보충(W-02-12 · 피처 004 · omf-all-around#230) — 이 화면이 관리 품목·실행 시각을 소유한다.
  'GET /logistics/replenishment-items': ['W-02-12'],
  'POST /logistics/replenishment-items': ['W-02-12'],
  'PUT /logistics/replenishment-items/{replenishmentItemId}': ['W-02-12'],
  'DELETE /logistics/replenishment-items/{replenishmentItemId}': ['W-02-12'],
  'POST /logistics/replenishment-requests': ['W-02-12'],
  'GET /logistics/replenishment-requests/arrivals': ['W-02-12'],
  'GET /logistics/replenishment-runs': ['W-02-12'],
  'POST /logistics/replenishment-requests/arrivals/{goodsIssueId}:receive': ['W-02-12'],
  'POST /logistics/shopfloor-receipts:bulk': ['W-02-12'],
  // 이동 중 재고(사용자 결정 2026-12-21) — 생산 창고 보충 화면에서 수령을 취소하고 남은 이동 중 수량을 처리한다.
  'POST /logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel': ['W-02-12'],
  'POST /logistics/warehouse-movements/differences:resolve': ['W-02-12'],
  // 이동 중 목록은 보충 화면과 재고 현황 관리(W-01-07)가 함께 본다 — 재고 조회의 inTransitQty 를 전표로 푼 것이다.
  'GET /inventory/in-transit': ['W-02-12', 'W-01-07'],
  // 자재별 재고 목록(재고 0 포함 · 사용자 승인 2026-12-25) — 자재 재고 관리 화면의 목록이다.
  // 창고 POP 재고 조회(P-06-02)도 읽지만 여기 넣지 않는다 — 403 을 선언한 경로라 넣으면 그 권한을 가진 «계정»에 열린다. 단말은 단말 범위가 판정한다.
  'GET /inventory/material-stocks': ['W-01-07'],
  // 수불 줄 목록(사용자 승인 2026-12-26) — 자재 재고 관리의 수불 이력이 수량 · 창고 · LOT 을 한 줄로 읽는다. 제품 재고 관리도 같은 권한 코드다.
  // 창고 POP 재고 조회(P-06-02)도 읽지만 여기 넣지 않는다 — 자재별 재고 목록과 같은 까닭이다. 단말은 단말 범위가 판정한다.
  'GET /inventory/transaction-lines': ['W-01-07'],
  // 위치별 재고 목록(사용자 승인 2026-12-26) — 창고 POP 단말만. 계정 세션은 서비스가 403 으로 막는다.
  'GET /inventory/location-stocks': ['P-06-02'],
  'GET /inventory/location-stock-zones': ['P-06-02'],
  // 라벨 발행 대상 목록(사용자 승인 2026-12-26) — POP 단말만. 계정 세션은 서비스가 403 으로 막는다.
  'GET /app/tool-label-targets': ['P-05-03'],
  'GET /app/location-label-targets': ['P-06-01'],
  'GET /app/location-label-zones': ['P-06-01'],
  // 자재를 쓰는 품목 목록 — 자재 재고 관리 화면이 자재에서 완제품을 고른다.
  'GET /planning/boms:where-used': ['W-01-07'],
  // 창고 간 수불 확인(사용자 결정 2026-12-21) — 생산 창고 보충 화면의 탭이다.
  'GET /logistics/warehouse-movements': ['W-02-12'],
  'GET /logistics/warehouse-movements/{itemId}': ['W-02-12'],
  'GET /logistics/warehouse-movement-documents': ['W-02-12'],
  // W/O별 자재 준비(사용자 결정 2026-12-21) — 생산 창고 보충 화면의 탭이다. 요청은 보충 요청을 만든다.
  'GET /logistics/material-readiness/work-orders': ['W-02-12'],
  'GET /logistics/material-readiness/items': ['W-02-12'],
  'POST /logistics/material-readiness/requests': ['W-02-12'],
  'POST /logistics/material-issue-requests/{materialIssueRequestId}:close-remaining': ['W-02-12'],
  'GET /logistics/replenishment-settings': ['W-02-12'],
  'PUT /logistics/replenishment-settings/warehouses/{warehouseId}': ['W-02-12'],
  'POST /logistics/replenishment-settings/warehouses/{warehouseId}:run': ['W-02-12'],
  // 자동 보충 켜고 끄기 — 실행 시각과 같은 설정 행이다(사용자 결정 2026-12-10 · 권한은 W-02-12).
  'PUT /logistics/replenishment-settings/warehouses/{warehouseId}/auto': ['W-02-12'],
  // 창고별 기록(실행 · 설정 변경) — 그 화면의 기록 창이다.
  'GET /logistics/replenishment-settings/warehouses/{warehouseId}/history': ['W-02-12'],
  // 출고 요청 0시 자동 배포 켜고 끄기(사용자 결정 2026-12-10) — 출고 요청 현황(W-02-11)은 상태만 보고, 바꾸는 것은 생산 창고 보충 화면이다.
  'GET /logistics/material-issue-release-settings': ['W-02-11', 'W-02-12'],
  'PUT /logistics/material-issue-release-settings/plants/{plantId}': ['W-02-12'],
  // 쓸 수 있는 양 — W-02-10 품목 줄의 남은 수량(omf-all-around#232).
  'GET /logistics/material-issue-requests/free-stock': ['W-02-10'],

  // `W-06-07` 물류 마스터 — §3 이 「창고 등록」만 적어 도출표에 `POST` 만 들어왔다.
  // 수정과 활성 전이는 같은 화면의 같은 자원이다.
  'PUT /mdm/warehouses/{warehouseId}': ['W-06-07'],
  'POST /mdm/warehouses/{warehouseId}:activate': ['W-06-07'],
  'POST /mdm/warehouses/{warehouseId}:deactivate': ['W-06-07'],
  'PUT /mdm/locations/{locationId}': ['W-06-07'],
  'POST /mdm/locations/{locationId}:activate': ['W-06-07'],
  'POST /mdm/locations/{locationId}:deactivate': ['W-06-07'],
  'POST /mdm/locations:rack': ['W-06-07'],
  // 관리웹 창고 배치도 · 재고 현황(W-CO-08)이 공장간 반송을 등록한다(사용자 결정 2026-12-25 · omf-mes-client#2799).
  // 조회 셋은 계약이 403 을 선언하지 않아 가드가 보지 않는다 — 화면 → 오퍼레이션 근거로 적는다.
  'POST /logistics/stock-transfers': ['W-CO-08'],
  'GET /logistics/stock-transfers': ['W-CO-08'],
  'GET /logistics/stock-transfers/{stockTransferId}': ['W-CO-08'],
  'GET /logistics/stock-transfers/{stockTransferId}/lines': ['W-CO-08'],
  // 같은 창고 안 위치 이동 — 창고 이동(`POST /logistics/stock-transfers`)과 같은 화면이다. 웹 화면이 생기면 더한다.
  'POST /logistics/location-moves': ['M-01-10'],
  'DELETE /mdm/locations/{locationId}': ['W-06-07'],
  'GET /mdm/locations/{locationId}/items': ['W-06-07'],
  'PUT /mdm/locations/{locationId}/items': ['W-06-07'],

  // `W-06-05` 품목 마스터(MES 확장 속성) — 도출표에 조회만 들어왔다(§3 이 좌측 목록만
  // 적었다). 편집이 그 화면의 본체다.
  'PUT /mdm/items/{itemId}': ['W-06-05'],
  'PUT /mdm/items/{itemId}/bu-item-maps': ['W-06-05'],
  // 품목의 생산 창고도 같은 화면에서 정한다(사용자 결정 2026-12-26).
  'POST /mdm/item-production-warehouses:assign': ['W-06-05'],
  // 품목 설비·금형 매핑도 같은 화면(「설비·금형」 탭)의 품목 기준정보다(장부 P-61).
  'POST /mdm/item-resource-maps': ['W-06-05'],
  'PUT /mdm/item-resource-maps/{itemResourceMapId}': ['W-06-05'],
  'PUT /mdm/items/{itemId}/external-codes': ['W-06-05'],
  'PUT /mdm/items/{itemId}/uom-conversions': ['W-06-05'],

  // `W-05-12` 설비·그룹 마스터 — §5-1 이 「중지」만 적어 도출표에 :deactivate 만 들어왔다.
  // 재개는 그 짝이고, 같은 화면의 같은 자원이다.
  'POST /mdm/equipment-groups/{equipmentGroupId}:activate': ['W-05-12'],
  // 품목-생산라인 연결은 생산라인 관리 화면의 「생산 품목」 탭이다(클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21).
  'POST /mdm/item-production-lines': ['W-05-12'],
  'PUT /mdm/item-production-lines/{itemProductionLineId}': ['W-05-12'],
  'POST /mdm/item-production-line-imports:validate': ['W-05-12'],
  'POST /mdm/item-production-line-imports': ['W-05-12'],
  // 설비도 같다 — 도출표에 :deactivate·:dispose 만 들어왔다. 재개는 중지의 짝이다.
  'POST /mdm/equipments/{equipmentId}:activate': ['W-05-11', 'W-05-12'],

  // `W-CO-06` 단말 관리 — §3 이 「등록·토큰 발급·공정 구성」만 적어 수정과 중지가
  // 도출표에 안 들어왔다. 같은 화면의 같은 자원이다.
  'PUT /mdm/terminals/{terminalId}': ['W-CO-06'],
  // FR-004 P01: 같은 관리자 단말 화면이 QR 발급을 누른다. 도출표의 M-CO-01은 유지한다.
  'POST /mdm/terminals/{terminalId}:issue-token': ['W-CO-06'],
  // 툴도 같다 — 도출표에 :deactivate·:dispose 만 들어왔다. 재개는 중지의 짝이다.
  'POST /mdm/molds/{moldId}:activate': ['W-05-13'],
  'POST /mdm/terminals/{terminalId}:activate': ['W-CO-06'],
  'POST /mdm/terminals/{terminalId}:deactivate': ['W-CO-06'],

  // `W-06-08` 예비품 마스터 — §5 가 「등록·올리기」만 적어 나머지가 도출표에 안 들어왔다.
  // 수정·전이·설비매핑은 같은 화면의 같은 자원이다.
  'PUT /mdm/spare-parts/{sparePartId}': ['W-06-08'],
  'POST /mdm/spare-parts/{sparePartId}:activate': ['W-06-08'],
  'POST /mdm/spare-parts/{sparePartId}:deactivate': ['W-06-08'],
  'PUT /mdm/spare-parts/{sparePartId}/equipments': ['W-06-08'],

  // `W-06-06` 「거래처 역할」 탭 — §3 이 탭만 적어 저장이 도출표에 안 들어왔다.
  // 거래처 본체는 ERP 수신본이라 고칠 것이 역할뿐이고, 그것이 이 화면의 본체다.
  'PUT /mdm/partners/{partnerId}/roles': ['W-06-06'],

  // `W-05-09` 작업 캘린더 — §5-A 가 등록만 적어 수정·중지가 도출표에 안 들어왔다.
  'PUT /mdm/work-calendars/{workCalendarId}': ['W-05-09'],
  'POST /mdm/work-calendars/{workCalendarId}:deactivate': ['W-05-09'],

  // `W-CO-02` 사용자·역할·권한 관리 — ⭐ 도출표에 «이미 있는» 키에 화면을 더하는 첫 자리다.
  // 도출표는 결재선 정의·결재함(`W-06-15`·`W-CO-09`)이 사용자를 «고른다»고만 적었다.
  // 정작 이 목록을 소유한 화면이 빠져 있다 — 요구서 §3-1 이 화면 «액션»(추가·저장·중지)만
  // 적어 좌측 목록이 도출되지 않는다. 그래서 두 표는 합집합으로 겹친다.
  'GET /app/users': ['W-CO-02'],

  // 같은 화면의 역할 탭. §3-1 이 「역할 추가」·「저장」·「사용 중지」만 적어 목록·수정·전이가
  // 도출표에 안 들어왔다. 넷 다 이 화면이 소유한 자원의 같은 자리다.
  'GET /app/roles': ['W-CO-02'],
  'PUT /app/roles/{roleId}': ['W-CO-02'],
  // LOT 수정 — 요구서 §3 이 「등록·라벨발행」만 액션으로 적어 수정이 도출표에서 빠졌다.
  // 만드는 화면이 고치는 것이 자연스럽다(M-01-02 자재LOT 스캔등록 · P-01-01 LOT 등록).
  'PUT /trace/lots/{lotId}': ['M-01-02', 'P-01-01'],
  // 반제품 수량 이력·조정(피처 018 · omf-all-around#365) — W-03-01 반제품 LOT 상세의 「수량 이력」 탭과 [조정].
  'GET /trace/lots/{lotId}/wip-history': ['W-03-01'],
  'POST /trace/lots/{lotId}/wip-adjustments': ['W-03-01-WIP-ADJ'],
  // 자재 관리 LOT 발행(피처 005 §1 · omf-all-around#254) — POP P-01-01 「LOT 등록」과 웹 W-01-14 「자재 관리 LOT 발행」이
  // 공급사·품목별 묶음을 만들고, 대기 목록을 보고, 대기 LOT 을 폐기한다. 두 화면이 이 넷의 주인이다.
  'POST /logistics/material-lot-batches': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lot-batches': ['P-01-01', 'W-01-14'],
  'GET /logistics/waiting-material-lots': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lot-pairs': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lot-suppliers': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lot-purchase-orders': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lot-purchase-order-lines': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lots': ['P-01-01', 'W-01-14'],
  'GET /logistics/material-lots/lookup': ['P-01-01', 'W-01-14'],
  'POST /logistics/material-lots/{lotId}:revise': ['P-01-01', 'W-01-14'],
  'POST /logistics/material-lots/{lotId}:divide': ['P-01-01', 'W-01-14'],
  // 분할 LOT 라벨(피처 008 · omf-all-around#289) — POP P-01-02 가 출고 QR 대신 부분 출고 분할 LOT 의 자재 LOT 라벨을 찍는다.
  'GET /logistics/split-material-lots': ['P-01-02'],
  'GET /logistics/goods-issue-bundles': ['P-01-02'],
  'GET /inventory/stock-direct-registration-lots': ['P-06-03'],
  // 위 세 목록을 합친 라벨 목록(사용자 승인 2026-12-26) — POP 단말만. 계정 세션은 서비스가 403 으로 막는다.
  'GET /logistics/print-labels': ['P-01-02', 'P-06-03'],
  'POST /trace/lots:void': ['P-01-01', 'W-01-14'],
  // PDA 입하 받기·해제·공급사 LOT(피처 005 §3) — 받기와 공급사 LOT 입력은 스캔 화면 M-01-01 뿐이고(M-01-03 에는 입력
  // 화면이 없다), 해제는 스캔 화면 카드와 입하 마감 화면 M-01-03 둘 다 한다.
  'POST /logistics/inbound-lots:receive': ['M-01-01'],
  'POST /logistics/inbound-lots/{inboundLotId}:unregister-lots': ['M-01-01', 'M-01-03'],
  'PATCH /logistics/inbound-lots/{inboundLotId}/lots/supplier-lot-no': ['M-01-01'],
  // 입하 마감은 스캔 화면 카드(M-01-01)와 입하 마감 화면(M-01-03) 둘 다, 마감 취소는 입하 마감 화면만 한다(피처 005 §3 · R-19).
  'POST /logistics/inbound-lots/{inboundLotId}:close-receipt': ['M-01-01', 'M-01-03'],
  'POST /logistics/inbound-lots/{inboundLotId}:reopen-receipt': ['M-01-03'],
  // 입하 LOT 조회(피처 005 §2) — PDA 두 화면, 입고 마감 W-01-16, 관리웹 입하 LOT 상태 표시(W-01-01)가 읽는다.
  'GET /logistics/inbound-lots': ['M-01-01', 'M-01-03', 'W-01-16', 'W-01-01'],
  'GET /logistics/inbound-lots/{inboundLotId}': ['M-01-01', 'M-01-03', 'W-01-16', 'W-01-01'],
  // 자재 관리 LOT 분리(피처 005 §3 · FR-040) — IQC 판정 화면(W-01-01)이 판정 확정 전에 불량 LOT 을 새 입하 LOT 으로 뗀다.
  'POST /logistics/inbound-lots/{inboundLotId}:split-lots': ['W-01-01'],
  'GET /logistics/inbound-lots/{inboundLotId}/split-preview': ['W-01-01'],
  // W-01-16 「입고 마감」(피처 005 §5 · R-23·R-24) — 관리자가 입하 LOT 의 P/O 배정을 고치고 최종 마감한다.
  // 배정 후보·수정·최종 마감은 이 화면에만 있는 액션이라 도출표에 화면 행이 없다.
  'GET /logistics/inbound-lots/{inboundLotId}/allocation-candidates': ['W-01-16'],
  'PUT /logistics/inbound-lots/{inboundLotId}/po-allocations': ['W-01-16'],
  // 「지난번 반품의 교환품」 표시 — 입하 마감이 자동으로 붙인 것을 같은 화면에서 고친다(사용자 결정 2026-12-25).
  'GET /logistics/inbound-lots/{inboundLotId}/replacement-candidates': ['W-01-16'],
  'PUT /logistics/inbound-lots/{inboundLotId}/replacements': ['W-01-16'],
  'POST /logistics/inbound-lots/{inboundLotId}:finalize': ['W-01-16'],
  // 외부 식별자 치환 — 계약이 이 자식 자원의 조회에 「근거: M-01-02 §4」라 적었고, 요구서가
  // 「부모의 화면이 곧 이 오퍼레이션의 화면」이라 답했다(`plan-uiux.md:852`). 부모를 소유한
  // 화면 하나만 적는다.
  'PUT /trace/lots/{lotId}/external-identifiers': ['M-01-02'],
  // LOT 통째 피킹 — 옛 `:pick` 과 같은 화면(M-04-01 제품 LOT 피킹)이다(피처 010 · omf-all-around#305).
  'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick-lot': ['M-04-01'],
  // OQC 불합격 LOT 교체·출하 관리 코드 — 같은 PDA 피킹 화면의 조작이다(피처 010).
  'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:replace': ['M-04-01'],
  'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:unpick': ['M-04-01'],
  'PUT /logistics/shipment-request-lots/{shipmentRequestLotId}/management-code': ['M-04-01'],
  // 출하 완료 — POP P-04-07 전용 화면이다. 계정 세션은 서비스가 403 으로 막는다(단말만 완료한다).
  'POST /logistics/shipment-requests/{shipmentRequestId}:complete': ['P-04-07'],
  // 지시서 코드 해석 — 피처 012 가 다른 사업부 지시서에 403 `BUSINESS_UNIT_MISMATCH` 를 선언해 가드가 보게 됐다. 단말(POP P-04-07)은
  // 가드가 세지 않고, 계정 세션은 지시서를 다루는 화면(출하 완료·PDA 피킹·출하 예정 목록·출하 취소) 중 하나면 된다.
  'GET /logistics/shipment-requests:lookup': ['P-04-07', 'M-04-01', 'W-04-02', 'W-04-12'],
  // 생산 LOT 수량 분리(피처 013) — POP P-04-08 스캔·분리, 목록은 PDA M-04-05 첫 스캔도 쓴다. 계정 세션은 서비스가 403.
  'GET /logistics/product-lot-splits:lookup': ['P-04-08'],
  'POST /logistics/product-lot-splits': ['P-04-08'],
  'GET /logistics/product-lot-splits': ['P-04-08', 'M-04-05'],
  'POST /logistics/product-lot-splits/{productLotSplitId}:confirm': ['M-04-05'],
  // 불량 기록 등록 — IQC 불합격 사유를 남기는 수입검사 판정 화면의 조작이다(omf-all-around#106 · 장부 P-42).
  // ⚠ #108(PQC 자재 불량)이 자기 화면을 여기 더한다.
  // #108 — 의심자재 등록(W-03-03)의 자재 불량 기록 · POP 자재 불량 등록(P-02-14)(장부 P-52).
  'POST /quality/defect-records': ['W-01-01', 'W-03-03', 'P-02-14'],
  // 검사 수동 등록(사용자 결정 2026-12-15) — 셋 중 하나면 지나가고, 서비스가 검사 종류별 화면을 다시 본다.
  'POST /quality/inspection-requests:manual': ['W-01-01', 'W-03-11', 'W-04-03'],
  'PUT /quality/inspection-requests/{inspectionRequestId}/manual': ['W-01-01', 'W-03-11', 'W-04-03'],
  'POST /quality/inspection-requests/{inspectionRequestId}:cancel': ['W-01-01', 'W-03-11', 'W-04-03'],
  // 품목별 IQC 검사 수준 지정·수동 변경(omf-all-around#64 · 장부 P-87) — 검사 수준 관리(W-03-12)를 검사기준 등록에 합쳤다(omf-all-around#357).
  'POST /quality/item-inspection-levels': ['W-06-02'],
  'PUT /quality/item-inspection-levels/{itemInspectionLevelId}': ['W-06-02'],
  // 시리얼 OQC 스캔·의뢰의 시리얼 판정 — OQC 출하검사 판정 화면(관리웹·POP)의 조회다(omf-all-around#68 · 장부 P-101).
  'GET /quality/oqc-serials/{serialNo}': ['W-04-03', 'P-04-06'],
  'GET /quality/inspection-requests/{inspectionRequestId}/oqc-serials': ['W-04-03', 'P-04-06'],
  // 제품 LOT OQC 스캔 — 관리웹 OQC 출하검사 판정 화면의 「LOT 스캔」 조회다.
  'GET /quality/oqc-lots/{lotNo}': ['W-04-03'],
  // 생산 창고 OQC(사용자 결정 2026-12-16) — POP 단말만 쓴다. 계정 세션은 서비스가 403 으로 막는다.
  'POST /quality/lot-holds/{lotHoldId}:cancel': ['M-01-04'], // PDA 단말만 — 재고를 찾아 LOT 을 스캔하는 화면에서 부른다(사용자 결정 2026-12-25)
  'GET /quality/lot-oqc-inspections:lookup': ['P-04-11'],
  'GET /quality/lot-oqc-inspections:refill-candidates': ['P-04-11'], // POP 단말만(사용자 결정 2026-12-25)
  'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel': ['P-04-11'], // POP 단말만(사용자 결정 2026-12-25)
  'POST /quality/lot-oqc-inspections': ['P-04-11', 'W-04-03'], // 관리웹 계정도 판정한다(사용자 결정 2026-12-21)
  // 부서×이벤트 알림 설정 — W-CO-11(알람 수신자 설정)이 재설계로 이 경로로 옮겨 간다. 기존 구독
  // 경로를 대신하는 같은 화면의 조회·저장·수신자 후보다(omf-all-around#160 · 장부 P-92).
  'GET /app/notification-settings': ['W-CO-11'],
  // 인계작업 알림 설정(W-CO-14)도 같은 수신자 고르기를 쓴다(omf-all-around#190 · 장부 P-134).
  'GET /app/notification-settings/recipient-candidates': ['W-CO-11', 'W-CO-14'],
  'GET /app/notification-settings/{departmentId}/{eventCode}': ['W-CO-11'],
  'PUT /app/notification-settings/{departmentId}/{eventCode}': ['W-CO-11'],
  // 공장×인계 작업 종류 알림 설정 — 설계 밖 화면 W-CO-14(인계작업 알림 설정)의 조회·저장이다(omf-all-around#190 · 장부 P-134).
  'GET /app/handover-alert-settings': ['W-CO-14'],
  'GET /app/handover-alert-settings/{plantId}/{alertTypeCode}': ['W-CO-14'],
  'PUT /app/handover-alert-settings/{plantId}/{alertTypeCode}': ['W-CO-14'],
  // Zalo 연결 설정 — 설계 밖 화면 W-CO-12(알림 연결 설정)의 조회·저장이다(omf-all-around#160 · 장부 P-96).
  'GET /app/zalo-connection': ['W-CO-12'],
  'PUT /app/zalo-connection': ['W-CO-12'],
  // 알림 발송 이력 — 설계 밖 화면 W-CO-13(알림 발송 이력)의 두 목록이다(omf-all-around#160 · 장부 P-98).
  'GET /app/notification-dispatches': ['W-CO-13'],
  'GET /app/zalo-deliveries': ['W-CO-13'],
  // OA 제품 검사표 기준 등록·수정·확정 — 검사표 기준 화면의 조작이다(omf-all-around#89 · 장부 P-102).
  'POST /quality/inspection-sheet-templates': ['W-06-24'],
  'PUT /quality/inspection-sheet-templates/{inspectionSheetTemplateId}': ['W-06-24'],
  'POST /quality/inspection-sheet-templates/{inspectionSheetTemplateId}:confirm': ['W-06-24'],
  // 폐기 · 작성 취소 — 같은 화면의 조작이다(omf-all-around#214).
  'POST /quality/inspection-sheet-templates/{inspectionSheetTemplateId}:obsolete': ['W-06-24'],
  // 재사용 — 같은 화면의 조작이다(omf-all-around#255).
  'POST /quality/inspection-sheet-templates/{inspectionSheetTemplateId}:reactivate': ['W-06-24'],
  'DELETE /quality/inspection-sheet-templates/{inspectionSheetTemplateId}': ['W-06-24'],
  // OA 제품 검사표 열기·머리·단계·NG — POP 제품 검사표 입력과 관리웹 제품 검사표 조회의 조작이다(#89 · 장부 P-102).
  'POST /quality/inspection-sheets:open-by-serial': ['P-02-15', 'W-03-13'],
  'PUT /quality/inspection-sheets/{inspectionSheetId}/header': ['P-02-15', 'W-03-13'],
  'PUT /quality/inspection-sheets/{inspectionSheetId}/steps/{stepCode}': ['P-02-15', 'W-03-13'],
  'PUT /quality/inspection-sheets/{inspectionSheetId}/ngs': ['P-02-15', 'W-03-13'],
  // 단계 서명·승인·확인·승인 취소 — 서명 권한이 있는 관리자만(#89 · 장부 P-102 · 담당자 결정 ②③⑦).
  'POST /quality/inspection-sheets/{inspectionSheetId}/steps/{stepCode}:sign': ['W-03-14'],
  'POST /quality/inspection-sheets/{inspectionSheetId}:approve': ['W-03-14'],
  'POST /quality/inspection-sheets/{inspectionSheetId}:check': ['W-03-14'],
  'POST /quality/inspection-sheets/{inspectionSheetId}:reopen': ['W-03-14'],
  // LOT 생산 이력 조회 화면의 입고·출고 현황 — 설계 밖 화면이라 그 화면만 연다(장부 P-119).
  'GET /logistics/goods-receipt-lines': ['W-02-09'],
  'GET /logistics/shipment-lines': ['W-02-09'],
  // 같은 화면의 정방향·역방향 — 목록과 LOT 하나의 사슬(장부 P-119).
  'GET /trace/material-lot-flows': ['W-02-09'],
  'GET /trace/product-lot-flows': ['W-02-09'],
  'GET /trace/lots/{lotId}/forward-flow': ['W-02-09'],
  'GET /trace/lots/{lotId}/backward-flow': ['W-02-09'],
  // 같은 화면의 기간별 이력 중 투입(장부 P-151).
  'GET /trace/material-input-lines': ['W-02-09'],
  // 자재 기준 생산 추적(W-02-13)·제품 기준 역추적(W-02-14) — 피처 015 · omf-all-around#355. 설계 밖 화면이라 그 화면만 연다.
  // 번호 풀기는 두 화면이 함께 쓰고 서비스가 direction 에 맞는 권한을 다시 본다(contracts 머리).
  'GET /trace/material-trace-lots': ['W-02-13'],
  'GET /trace/product-trace-lots': ['W-02-14'],
  'GET /trace/trace-starts': ['W-02-13', 'W-02-14'],
  'GET /trace/forward-tree': ['W-02-13'],
  'GET /trace/backward-tree': ['W-02-14'],
  'POST /trace/forward-exports': ['W-02-13'],
  'POST /trace/backward-exports': ['W-02-14'],
  // 공지 — 요구서 §3 이 「작성·확인·닫기」만 액션으로 적어 게시·종료·수정·확인현황이
  // 도출표에서 빠졌다. 셋 다 W-CO-04(공지 관리)가 부르는 «관리자» 동작이고, 확인 현황도
  // 계약이 「확인을 요구한 공지에서만 «관리자»가 본다」로 적었다.
  'PUT /app/notices/{noticeId}': ['W-CO-04'],
  'POST /app/notices/{noticeId}:publish': ['W-CO-04'],
  'POST /app/notices/{noticeId}:close': ['W-CO-04'],
  'GET /app/notices/{noticeId}/acknowledgements': ['W-CO-04'],
  // 라벨·출력물 발행 — 도출표에는 기존 여덟 화면이 있지만 검사성적서(`W-04-03`) 호출 셸이
  // 빠졌다. 같은 발행 POST를 사용한다(I-27 R11).
  // GET·결과보고에는 계약상 403이 없으므로 이 권한을 확대하지 않는다. // 결정 — 통보(레인 B)
  // ⭐ P-06-01(창고 적재 위치 라벨 발행)을 더한다 — 그 화면이 «스스로» 위치 라벨을 발행한다
  //    (장부 P-28). 설계 화면 목록에 없는 화면이라 도출표가 줄 수 없다.
  //    ⚠ 이 줄 말고는 넣지 않는다. `PermissionGuard` 는 세션이 없으면 보지 않는데 이 화면은
  //      POP 전용이다 — 다른 경로에 넣어도 단말에는 효과가 없고, 이 권한을 가진 «계정»에게만 열린다.
  //    P-05-03(금형 QR 라벨 발행 · 사용자 지시 2026-12-11)도 같은 까닭으로 이 줄에만 넣는다.
  'POST /app/document-issues': ['W-04-03', 'P-05-03', 'P-06-01', 'P-06-03'],
  // ⭐ P-06-02(재고 조회)는 설계 밖 창고 POP 화면이라 도출표가 주지 않는다(사용자 결정 2026-12-02) — 품목별·위치별 잔액을 읽는다.
  //    조회는 계약이 403 을 선언하지 않아 가드가 보지 않지만, 화면 → 오퍼레이션 근거로 남긴다.
  'GET /inventory/balances': ['P-06-02'],
  // ⭐ 퍼지는 설계 밖이다 — POP 생산 작업(P-02-04)의 퍼지 탭(사용자 결정 2026-12-11). 관리웹은 실적 조회(W-02-05)가 목록만 읽는다.
  'GET /production/purges': ['P-02-04', 'W-02-05'],
  'POST /production/purges': ['P-02-04'],
  'POST /production/purges/{purgeId}:cancel': ['P-02-04'],
  // ⭐ P-02-17(작업 이력)도 설계 밖 POP 화면이다(사용자 결정 2026-12-09) — 이력 목록(`workHistory=true`)을 읽는다. 위와 같이 근거로 남긴다.
  'GET /production/work-orders': ['P-02-17'],
  'GET /production/work-orders/{workOrderId}/work-log': ['P-02-17'],
  // 「툴 사용실적」 탭 — 그 W/O 의 타발수 입력 이력(`workHistory=true&workOrderId=`).
  'GET /maintenance/tool-usages': ['P-02-17'],
  // ⭐ P-06-04(라벨 발행 이력)도 설계 밖 POP 화면이다(사용자 결정 2026-12-09) — 대상 없이 기간으로 읽는다. 위와 같이 근거로 남긴다.
  'GET /app/document-issues': ['P-06-04'],
  // ⭐ P-04-09(출하 이력)도 설계 밖 POP 화면이다(사용자 결정 2026-12-09) — 출하 목록을 최신순(`sort=shippedAtDesc`)으로, 상세를 그대로 읽는다. 위와 같이 근거로 남긴다.
  'GET /logistics/shipments': ['P-04-09'],
  'GET /logistics/shipments/{shipmentId}': ['P-04-09'],
  // ⭐ P-04-10(검사 이력)도 설계 밖 POP 화면이다(사용자 결정 2026-12-09) — OQC 의뢰를 `inspectionHistory=true` 로, 상세와 옛 의뢰의 결과 목록을 그대로 읽는다. 위와 같이 근거로 남긴다.
  // W-02-08 은 W/O 진행현황 상세의 검사 탭이다 — `workOrderId` 로 읽는다(omf-mes-client#2728). 계약이 403 을 선언하지 않아 가드가 보지 않지만 근거로 남긴다.
  'GET /quality/inspection-requests': ['P-04-10', 'W-02-08'],
  'GET /quality/inspection-requests/{inspectionRequestId}': ['P-04-10'],
  'GET /quality/inspection-results': ['P-04-10'],
  'POST /app/roles/{roleId}:activate': ['W-CO-02'],
  'POST /app/roles/{roleId}:deactivate': ['W-CO-02'],
  'PUT /app/roles/{roleId}/permissions': ['W-CO-02'],
  'PUT /app/users/{appUserId}': ['W-CO-02'],
  'POST /app/users/{appUserId}:activate': ['W-CO-02'],
  'POST /app/users/{appUserId}:deactivate': ['W-CO-02'],
  'PUT /app/users/{appUserId}/roles': ['W-CO-02'],
  'PUT /app/users/{appUserId}/data-scopes': ['W-CO-02'],
  // 계정 ↔ 작업자 연결도 같은 사용자 관리 화면의 조작이다(omf-all-around#104 · 장부 P-38).
  'PUT /app/users/{appUserId}/worker': ['W-CO-02'],

  // `W-06-01` Routing 등록·관리 — §3-2 가 「신규 Rev 발행」·「저장」·「확정」·「폐기」를
  // 적어 헤더 수정과 기본 Rev 지정이 도출표에 안 들어왔다. 셋 다 이 화면의 같은 자리다.
  'PUT /planning/routings/{routingId}': ['W-06-01'],
  'POST /planning/routings/{routingId}:set-default': ['W-06-01'],
  'PUT /planning/routings/{routingId}/operations': ['W-06-01'],
  'PUT /planning/routings/{routingId}/operation-dependencies': ['W-06-01'],
  'POST /planning/routings/{routingId}:confirm': ['W-06-01'],
  'POST /planning/routings/{routingId}:obsolete': ['W-06-01'],
  'POST /planning/routings/{routingId}:new-revision': ['W-06-01'],
  // 작성중 Rev 취소(omf-all-around#231) — 같은 Routing 화면의 쓰기라 W-06-01. 검사기준 작성중 버전 취소와 같은 짝.
  'DELETE /planning/routings/{routingId}': ['W-06-01'],

  // `W-06-05` 수신본 확장속성 편집 — §3-6 이 「구성품 확장 열 편집」으로 이 경로를 적었는데
  // 요구서가 `.../components/{id}` 로, 계약이 `.../components/{bomComponentId}` 로 써서
  // 도출기의 「계약에 실재하는 것만 남긴다」 걸러내기에 떨어졌다(실측).
  'PUT /planning/boms/{bomId}/components/{bomComponentId}': ['W-06-05'],

  // `W-02-02` W/O 전개·편성 — 계획 수정. 도출표는 화면 «액션»만 긁어 「계획 추가·삭제」만
  // 들어왔고 수정이 빠졌다(`W-02-02` §7 DS 매핑 「계획 편집 표 — 편집 그리드」 + §3 ②
  // 행별 라인 Select 근거 — I-24.md R-13).
  'PUT /planning/production-plans/{productionPlanId}': ['W-02-02'],

  // `W-02-04` W/O 확정·배포 — 배포 화면이 확정 게이트와 If-Match ETag 를 유효성 판정·상세
  // 조회로 다시 읽는다(클라이언트 실측 · PLAN-WO-01 W6). 도출표에 없어 이 권한만 가진 계정은
  // 유효성 GET 이 403 이라 배포 버튼이 막힌다. 상세 GET 은 계약이 403 을 선언하지 않아 가드가
  // 보지 않지만, 화면이 부르는 자리를 같은 줄로 남긴다.
  'GET /production/work-orders/{workOrderId}/validation': ['W-02-04'],
  'GET /production/work-orders/{workOrderId}': ['W-02-04'],
  // 배포 확인의 자재 소요·단위 환산 — 설계 밖 경로라 도출표에 없다. 배포 화면이 확인 단계에서 부른다.
  'GET /production/work-orders/{workOrderId}/material-requirements': ['W-02-04'],
  'GET /production/work-order-material-requirements': ['W-02-04'],

  // `W-06-10` 연계 동기화 현황·실패 재처리 — 계약 x-internal-note 가 「소관 = W-06-10
  // (공유계약 B-4-1 ④ · 중복 구현 금지)」라 직접 적었다. `W-06-10` §5-1 액션 8건에 이
  // 액션이 «없다» — 잠정 등록이다(I-24.md R-13). 부르는 화면이 오늘 0건이어도 가드가
  // 등록을 요구한다(미등록이면 500 · 선례 `POST /production/material-returns`).
  'POST /planning/production-orders/{productionOrderId}:resync': ['W-06-10'],

  // `W-02-01` 작업지시 목록 — 테스트용 ERP W/O 수기 등록(P-30 · 설계에 없는 경로). 그 화면이
  // ERP W/O 를 소유한다. 화면에 버튼은 없다 — API 로만 부른다.
  'POST /planning/production-orders': ['W-02-01'],
  'POST /planning/production-orders/{productionOrderId}:unconfirm-plans': ['W-02-02'],
  // 계획 밀기 미리 보기·밀기(사용자 결정 2026-12-17) — 생산계획 화면에서 계획을 확정하는 사람이 민다.
  'POST /planning/production-plans/{productionPlanId}:preview-postpone': ['W-02-02'],
  'POST /planning/production-plans/{productionPlanId}:postpone': ['W-02-02'],
  'POST /planning/production-orders/internal': ['W-02-01'],
  // ERP W/O 엑셀 업로드(사용자 결정 2026-12-17) — ERP W/O 목록 화면에서 올린다.
  'POST /planning/production-order-imports:validate': ['W-02-01'],
  'POST /planning/production-order-imports': ['W-02-01'],
  'GET /planning/production-orders/{productionOrderId}/erp-link': ['W-02-02'],
  'POST /planning/production-orders/{productionOrderId}/erp-link': ['W-02-02'],
  'POST /planning/production-orders/{productionOrderId}/erp-link/receipts': ['W-02-02'],

  // `W-02-01`·`W-02-02` — ERP W/O 자동 계획 재시도(P-67 · 설계에 없는 경로). 재시도 버튼이 ERP W/O 목록(W-02-01)에
  // 있고, 하는 일은 수신 때 서버가 하는 것과 같다. 계획을 세우고 확정하므로 계획 화면(W-02-02)도 문다.
  'POST /planning/production-orders/{productionOrderId}:auto-plan': ['W-02-01', 'W-02-02'],
  // 계획 제안 조회·선택 확정 — ERP W/O 목록(W-02-01)에서 고르고 계획(W-02-02)을 세우고 확정한다. `:auto-plan` 을 대신한다.
  'GET /planning/production-orders:plan-proposals': ['W-02-01', 'W-02-02'],
  'POST /planning/production-orders/{productionOrderId}:confirm-plan-proposal': ['W-02-01', 'W-02-02'],
  'POST /planning/production-orders/{productionOrderId}:revalidate-plan-proposal': ['W-02-01', 'W-02-02'],
  // ERP W/O 한 건의 감사 기록 — 계획 제안 확정이 남긴 작성중 계획 대체·입고 창고 수동 변경·휴일 직접 지정을 생산계획(W-02-01·W-02-02)과
  // 작업지시(W-02-03·W-02-04) 화면에서 본다(사용자 요구 — 작업지시 화면에서 「누가 언제 바꿨나」). 횡단 조회 `GET /audit/events` 는 주지 않는다 —
  // 그것은 모든 공장·모든 대상의 기록을 낸다.
  'GET /planning/production-orders/{productionOrderId}/audit-events': ['W-02-01', 'W-02-02', 'W-02-03', 'W-02-04'],
  // 계획 날짜를 고르는 두 화면(자동 분배·분할)이 근무일을 본다 — 계획 제안 조회와 같은 권한이다.
  'POST /planning/working-days:resolve': ['W-02-01', 'W-02-02'],
  // 처리 화면 BOM 단계·제안 검토(W-02-01·W-02-02)와 배포 확인(W-02-04)이 구성 자재 가용 수량을 본다(omf-all-around#320).
  'POST /planning/boms:material-availability': ['W-02-01', 'W-02-02', 'W-02-04'],

  // `W-06-03` 불량코드 2계층 마스터 — §3-4 가 「대분류 추가」·「상세 추가」만 적어
  // 수정·활성 전이가 도출표에 안 들어왔다.
  'PUT /quality/defect-codes/{defectCodeId}': ['W-06-03'],
  'POST /quality/defect-codes/{defectCodeId}:activate': ['W-06-03'],
  'POST /quality/defect-codes/{defectCodeId}:deactivate': ['W-06-03'],

  // `W-06-02` 검사기준 등록 — §3-3 이 「기준 추가」·「승인」만 적어 수정·활성 전이가
  // 도출표에 안 들어왔다. 넷 다 이 화면이 소유한 자원의 같은 자리다.
  'PUT /quality/inspection-plans/{inspectionPlanId}': ['W-06-02'],
  'POST /quality/inspection-plans/{inspectionPlanId}:activate': ['W-06-02'],
  // 복사 — 같은 화면의 조작이다(omf-all-around#255).
  'POST /quality/inspection-plans/{inspectionPlanId}:copy': ['W-06-02'],
  'POST /quality/inspection-plans/{inspectionPlanId}:deactivate': ['W-06-02'],
  'PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}': ['W-06-02'],
  'PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}/items': ['W-06-02'],
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:confirm': ['W-06-02'],
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:obsolete': ['W-06-02'],
  // 재사용 — 같은 화면의 조작이다(omf-all-around#258).
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:reactivate': ['W-06-02'],
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:new-revision': ['W-06-02'],
  // 작성중 버전 취소(장부 P-128) — 신규 버전 발행의 되돌림이라 같은 화면이다.
  'DELETE /quality/inspection-plan-versions/{inspectionPlanVersionId}': ['W-06-02'],
  // 검사기준 엑셀 올리기(장부 P-140) — 같은 화면 헤더의 [엑셀 올리기]다.
  'POST /quality/inspection-plans:import': ['W-06-02'],
  // 검사 기준 준비 상태(사용자 결정 2026-12-09) — 출하작업지시 생성(W-04-01)이 편성 전에 「OQC 검사 생략」 품목을 알린다.
  // 검사기준 화면 권한이 없는 영업·출하 담당이 부르므로 W-06-02 가 아니다.
  'GET /quality/inspection-plans:readiness': ['W-04-01'],
  // 검사기준 버전 도면 추가·바꾸기·빼기(omf-all-around#227) — 같은 화면 버전 상세 「도면」 탭이다.
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}/drawings': ['W-06-02'],
  'PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}/drawings/{attachmentId}': ['W-06-02'],
  'DELETE /quality/inspection-plan-versions/{inspectionPlanVersionId}/drawings/{attachmentId}': ['W-06-02'],
  // 검사기준 버전 원본 파일 붙이기·빼기(사용자 결정 2026-12-07) — 같은 화면 버전 상세다.
  'POST /quality/inspection-plan-versions/{inspectionPlanVersionId}/attachments': ['W-06-02'],
  'DELETE /quality/inspection-plan-versions/{inspectionPlanVersionId}/attachments/{attachmentId}': ['W-06-02'],

  // `M-01-05` 적치·입고 완료 — ⭐ 도출표에 «이미 있는» 키에 화면을 더하는 둘째 자리다
  // (`GET /app/users` 선례). 도출표는 제품 입고(`M-04-04`)만 적었는데 자재 적치를 소유한
  // 화면은 `M-01-05` 다(§5-7 액션 [적치 완료]) — 없으면 물류담당이 403 을 받는다.
  'POST /logistics/putaway-tasks/{putawayTaskId}:complete': ['M-01-05'],
  // `M-01-07` 임시 위치 적재 — 계약이 403 을 선언했는데 도출표에 없다(미등록이면 500 ·
  // `permission.guard.ts:47-53`). ⛔ `M-04-04` 를 넣지 않는다 — 그 화면 §5-6 이
  // 「임시 위치 적재는 `M-01-07` 이 자재 전용이라 제품용 경로가 없다」라 적었다.
  'POST /logistics/putaway-tasks/{putawayTaskId}:complete-temporary': ['M-01-07'],
  // 지시 없는 구매 입고 적치(피처 009 · omf-all-around#294 · FR-041) — 목록·LOT 확인은 적치(M-01-05)와 임시 적치(M-01-07)가
  // 함께 읽고, 위치 판정은 적치 화면만 부른다.
  'GET /logistics/putaway-pending-lots': ['M-01-05', 'M-01-07'],
  'GET /logistics/putaway-pending-lots:lookup': ['M-01-05', 'M-01-07'],
  'GET /logistics/putaway-pending-lots/{lotId}/location-check': ['M-01-05'],
  // 적치(지정·미지정 위치 — 미지정이면 보관 품목 자동 추가 포함)는 M-01-05, 창고만 고르는 임시 적치는 M-01-07.
  'POST /logistics/putaway-pending-lots/{lotId}:putaway': ['M-01-05'],
  'POST /logistics/putaway-pending-lots/{lotId}:putaway-temporary': ['M-01-07'],
  // PDA 적치 기록(M-01-14 · 피처 011 · omf-all-around#325) — 새 화면 권한을 만들지 않고 적치(M-01-05)·임시 적치(M-01-07)
  // 화면을 쓰는 사람이 본다(plan 「설계에서 정한 세부」). 단말 전용이라 계정 세션은 서비스가 401 로 막는다.
  'GET /logistics/putaway-records': ['M-01-05', 'M-01-07'],

  // `W-06-09` ERP-MES I/F 연계정의 관리 — §3 이 「정의 추가」만 적어 수정·활성 전이·연결
  // 시험이 도출표에 안 들어왔다. 넷 다 이 화면이 소유한 자원의 같은 자리다.
  'PUT /integration/interface-definitions/{interfaceDefinitionId}': ['W-06-09'],
  'POST /integration/interface-definitions/{interfaceDefinitionId}:activate': ['W-06-09'],
  'POST /integration/interface-definitions/{interfaceDefinitionId}:deactivate': ['W-06-09'],
  'POST /integration/interface-definitions/{interfaceDefinitionId}:test-connection': ['W-06-09'],

  // `W-06-10` 연계 동기화 현황·실패 재처리 — §3 이 「재처리(선택 일괄)」만 적어 상세와
  // 단건 재처리가 도출표에 안 들어왔다. 셋 다 한 화면의 같은 자리다.
  'GET /integration/messages/{integrationMessageId}': ['W-06-10'],
  'POST /integration/messages/{integrationMessageId}:retry': ['W-06-10'],
  // `W-06-12` ERP 송신 — 고른 송신 항목의 송신 예정 목록(`statusCode=PENDING`)을 읽는다.
  // 요구서 §3 에 없는 자리다(사용자 지시 2026-10-27 · 장부 P-129).
  'GET /integration/messages': ['W-06-12'],
  // ERP 에 안 올린 반품 · 반송(사용자 결정 2026-12-25) — ERP 송신을 맡은 사람이 ERP 와 맞추려고 본다.
  'GET /integration/erp-unsent-returns': ['W-06-12'],
  // 보낼 내용(사용자 결정 2026-12-17) — ERP 송신 화면과 연계 메시지 화면이 같은 내용을 본다.
  'GET /integration/messages/{integrationMessageId}/send-content': ['W-06-10', 'W-06-12'],
  // 하루 묶음에 든 전표(사용자 결정 2026-12-25) — 보내는 내용과 같은 화면에서 본다.
  'GET /integration/messages/{integrationMessageId}/day-sources': ['W-06-10', 'W-06-12'],
  // 이동 하루 합산에 든 수령 전표(사용자 결정 2026-12-21) — 보내는 내용과 같은 화면에서 본다.
  'GET /integration/messages/{integrationMessageId}/move-receipts': ['W-06-10', 'W-06-12'],
  // 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21) — OQC 검사 관리 화면에서 켜고 끈다.
  // 켜고 끄는 칸이 검사기준 등록(W-06-02) 목록에도 있다 — 클라이언트 요청 2026-12-21.
  'GET /quality/item-oqc-settings': ['W-04-03', 'W-06-02'],
  'PUT /quality/item-oqc-settings': ['W-04-03', 'W-06-02'],
  // 공장별 ERP 받기 · 보내기(사용자 결정 2026-12-17) — 스위치는 연동 현황 화면에 있고, 송신 화면은 상태만 보인다.
  'GET /integration/erp-plant-settings': ['W-06-10', 'W-06-12'],
  'PUT /integration/erp-plant-settings': ['W-06-10'],

  // `W-06-15` 결재선 정의 — 그 화면이 결재선·결재단계의 마스터를 소유한다(§0 범위:
  // 「결재선 **정의**(`approval_route` + `approval_route_step`)만」). 도출표는 요구서 §3 의
  // 화면 «액션»만 긁어 등록(POST)만 들어왔고, 수정·단계 치환·활성 전이가 빠졌다 —
  // 요구서 §3-1 이 네 액션을 이 경로들에 직접 짝지었다(결재선 수정 / 단계 추가·삭제·재배치 /
  // 사용·사용 안 함).
  'PUT /app/approval-routes/{approvalRouteId}': ['W-06-15'],
  'PUT /app/approval-routes/{approvalRouteId}/steps': ['W-06-15'],
  'POST /app/approval-routes/{approvalRouteId}:activate': ['W-06-15'],
  'POST /app/approval-routes/{approvalRouteId}:deactivate': ['W-06-15'],

  // `W-01-11` 신규 P/O 등록 — 그 화면이 P/O 헤더·라인이라는 «자원의» 마스터를 소유한다
  // (§0 범위: 「초과 입하분의 사후 P/O 등록」). 도출표는 화면 «액션»만 긁어 등록(POST)만
  // 들어왔고 헤더 수정·라인 치환·승인 요청이 빠졌다.
  // ⚠ 근거는 «자원 소유» 하나로 통일한다(재수립 R-9 · uiux 7-(1)) — §5-1 의 「라인 추가·
  //   삭제」는 등록 폼 «안»의 행위라 `POST` 본문으로 가고 이 경로들이 아니다.
  'PUT /logistics/purchase-orders/{purchaseOrderId}': ['W-01-11'],
  'PUT /logistics/purchase-orders/{purchaseOrderId}/lines': ['W-01-11'],
  'POST /logistics/purchase-orders/{purchaseOrderId}:request-approval': ['W-01-11'],

  // `W-01-12` 재고조정 §5-6 액션 표 「전기 — 승인 후(또는 승인 불요 시 상신 즉시)」.
  // 도출표는 화면 «액션»만 긁어 「조정 상신」만 들어왔고 전기가 빠졌다.
  // ⚠ 2026-12-03 — 재고조정 탭을 없애고 조정을 재고 현황 관리로 옮겼다(omf-all-around#394) — 권한도 W-01-07 이다.
  'POST /inventory/adjustments/{inventoryAdjustmentId}:post': ['W-01-07'],
  // `W-01-12` §5-6 「라인 추가·수정 — 직접 등록 시」 · §7 DS 매핑 「조정 라인 편집 표 —
  // 편집 그리드」. 계약은 이 경로에 화면을 안 적었으나 「부모 자원 GET 의 ETag 를 If-Match 로
  // 쓴다」로 부모를 지목하고, 부모의 화면이 곧 이 오퍼레이션의 화면이다.
  'PUT /inventory/adjustments/{inventoryAdjustmentId}/lines': ['W-01-07'],

  // 재고 직접 등록(omf-all-around#376) — 설계 밖 화면 `W-01-17`. 등록 · 고쳐 다시 상신 · 반영과, 입력 팝업이 부르는
  // 기준정보 · 사유 코드 · 결재 진행 조회다(도출표와 합집합이라 기존 화면은 그대로 부른다).
  'POST /inventory/stock-direct-registrations': ['W-01-17'],
  'PUT /inventory/stock-direct-registrations/{stockDirectRegistrationId}': ['W-01-17'],
  // 반영 뒤 [발주 연결] · [작업지시 연결](omf-all-around#383) — 같은 화면의 처리 이력 팝업에서 한 번 잇는다.
  'POST /inventory/stock-direct-registrations/{stockDirectRegistrationId}:link-purchase-order': ['W-01-17'],
  'POST /inventory/stock-direct-registrations/{stockDirectRegistrationId}:link-production-order': ['W-01-17'],
  // 엑셀 묶음(omf-all-around#495) — 자재 · 제품 재고 관리의 「재고 직접 등록」 탭. 화면 코드가 따로 생기기 전까지 W-01-17 이다.
  'POST /inventory/stock-direct-registration-batches:validate': ['W-01-17'],
  'POST /inventory/stock-direct-registration-batches': ['W-01-17'],
  'GET /mdm/code-values': ['W-01-17'],
  'GET /mdm/items': ['W-01-17'],
  'GET /mdm/warehouses': ['W-01-17'],
  'GET /mdm/locations': ['W-01-17'],
  'GET /planning/routings': ['W-01-17'],
  'GET /planning/routings/{routingId}/operations': ['W-01-17'],
  'GET /app/approval-requests/{approvalRequestId}': ['W-01-17'],

  // 실사 — 계약이 403을 선언했지만 화면 액션 도출표에는 빠진 두 자리다.
  // 모바일은 한 위치의 실물 카운트(M-01-11), 관리웹은 마감을 소유한다 — 재고실사 화면(W-01-04)을
  // 현황 관리(W-01-07)로 합쳐 마감도 그 화면 몫이다(omf-all-around#393). 현황 관리는 실물 수량도 입력하므로
  // 치환도 함께 연다 — 없으면 PDA 권한(M-01-11)이 없는 관리웹 역할이 [실사 수량 저장]에서 403 이다.
  'PUT /inventory/counts/{inventoryCountId}/lines': ['M-01-11', 'W-01-07'],
  'POST /inventory/counts/{inventoryCountId}:close': ['W-01-07'],

  // `W-01-06`·`W-01-07`(옛 `W-04-10` · omf-all-around#395) 폐기 요청 — 부르는 화면이 실제로 0건이나 `PermissionGuard` 가 등록을
  // 요구한다(미등록이면 500). 소유자를 폐기 두 화면으로 둔다 — 두 화면의 §3 액션표에 라인
  // 편집이 없어(「승인 요청」·「기타출고 처리」뿐) 도출표에 치환이 안 들어왔다.
  // ⚠ `M-01-09` §8 #1 이 「⛔ 라인 치환은 쓸 수 없다」라 적었다(I-4.md §6-1 · R-8 · 문의 030).
  'PUT /logistics/goods-issues/{goodsIssueId}/lines': ['W-01-06', 'W-01-07'],

  // `M-01-01` 입하 등록 — 도출표에 POST 만 들어왔다(§3 이 등록 액션만 적었다).
  // ⚠ 두 PUT 을 부르는 화면이 01 도메인 26장에 «없다»(문의 026) — 화면이 정해지기 전까지
  //   등록 화면으로 잠정 등록한다. 미등록이면 `PermissionGuard` 가 던져 500 이 된다.
  'PUT /logistics/inbound-receipts/{inboundReceiptId}': ['M-01-01'],
  'PUT /logistics/inbound-receipts/{inboundReceiptId}/lines': ['M-01-01'],

  // `M-01-08` 자재 출고 피킹 — `M-01-08` §5-8 의 액션 [피킹] — 요구서 §3 이 하위 자원 액션을
  // 안 적어 도출되지 않는다.
  'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick': ['M-01-08'],
  // 품목 단위 지시서의 LOT 집기(사용자 결정 2026-12-26) — 같은 화면에서 줄을 고르지 않고 LOT 을 찍는다.
  'POST /logistics/picking-orders/{pickingOrderId}:pick-item': ['M-01-08'],
  // 피킹 봉지 빼기(사용자 결정 2026-12-21) — 같은 PDA 피킹 화면에서 봉지 수를 줄인다.
  'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:unpick-lots': ['M-01-08'],
  // PDA 자재 피킹 출고 취소(사용자 결정 2026-12-25) — 잘못 확정한 출고를 피킹 화면 둘(자재창고 · 생산창고)에서 결재 없이 되돌린다.
  'POST /logistics/goods-issues/{goodsIssueId}:cancel': ['M-01-08', 'M-01-16'],
  // 반품 · 폐기 반출 확정 — PDA 단말만. 자재 출고 피킹 화면의 「반품·폐기 반출」에서 부른다(사용자 결정 2026-12-25).
  'POST /logistics/goods-issues/{goodsIssueId}:scan-post': ['M-01-08'],
  // 출고 확정 — 관리웹 반품 화면의 [출고 확정](PDA 를 쓸 수 없을 때). 도출표의 `W-01-06`·`W-01-07` 에 더해진다.
  // 이 화면 권한만 있는 계정은 공급사 반품만 확정한다 — 유형은 컨트롤러가 본다(사용자 결정 2026-12-26).
  'POST /logistics/goods-issues/{goodsIssueId}:post': ['W-01-05'],
  // 확정 전 공급사 반품 취소 — 관리웹 반품 화면. 결재를 거치지 않는다(사용자 결정 2026-12-25).
  'POST /logistics/goods-issues/{goodsIssueId}:cancel-registered': ['W-01-05'],
  // 생산창고 출고(피처 021 · PDA M-01-16 · omf-all-around#374) — 통째 지시서는 그 화면만 집고 완료한다(FR-019).
  'POST /logistics/picking-orders/{pickingOrderId}:pick-lot': ['M-01-16'],
  'POST /logistics/picking-orders/{pickingOrderId}:unpick-lot': ['M-01-16'],
  'GET /logistics/picking-orders/{pickingOrderId}/completion-preview': ['M-01-16'],
  'POST /logistics/picking-orders/{pickingOrderId}:complete': ['M-01-16'],

  // `M-01-06` 입하 오류 등록 — 그 화면이 이 자원의 유일한 소유자다(계약 description 근거).
  'POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances': ['M-01-06'],

  // 반납 입고(피처 019 · omf-all-around#367) — POP P-01-03·PDA M-01-15 가 LOT 조회·W/O 로 찾기·등록을 함께 쓴다.
  // 문의 050(소유 화면 미정)이 여기서 닫힌다. POP 단말은 계정 권한이 아니라 단말 창고 지정으로 연다(사용자 결정 2026-12-10).
  'GET /production/material-returns/lot-lookup': ['P-01-03', 'M-01-15'],
  'GET /production/material-returns/location-lookup': ['P-01-03', 'M-01-15'],
  'GET /production/material-returns/work-orders': ['P-01-03', 'M-01-15'],
  'GET /production/material-returns/work-orders/{workOrderId}/lots': ['P-01-03', 'M-01-15'],
  'POST /production/material-returns': ['P-01-03', 'M-01-15'],

  // `P-02-01` 작업 시작 — 그 화면이 세션 작업자 목록을 소유한다(계약 `GET …/workers` 근거 =
  // `P-02-01` §5 · §5-A 가 `work_session_worker` 를 「작업자 — 사번 귀속 — REQ-PR-0023」으로
  // 자기 표에 실었다). `plan-api.md` 972행이 이 둘을 「S15 · 등록이 필요한 오퍼레이션」으로
  // 이미 셌다 — 도출표에 없고 계약이 403 을 선언해 미등록이면 `PermissionGuard` 가 500 을 낸다.
  // ⚠ 참여·이탈을 «부르는» 화면은 0건이다 — 화면이 정해지면 그때 옮긴다(설계 미정 — 문의 057).
  'POST /production/work-sessions/{workSessionId}/workers': ['P-02-01'],
  'POST /production/work-sessions/{workSessionId}/workers/{workSessionWorkerId}:leave': ['P-02-01'],
  // 작업 세션 강제 종료 — W/O 마감 화면(`W-02-05`)이 마감을 막는 열린 세션을 닫는다(장부 P-108).
  'POST /production/work-sessions/{workSessionId}:force-end': ['W-02-05'],
  // 작업 시작 취소 — 작업 시작 화면(`P-02-01`)이 잘못 시작한 세션을 되돌린다(omf-all-around#484).
  'POST /production/work-sessions/{workSessionId}:cancel-start': ['P-02-01'],
  // 금형 확인 — 투입 화면(`P-02-03`)이 스캔한 계획 금형을 열린 세션에 남긴다(사용자 결정 2026-12-26).
  'POST /production/work-sessions/{workSessionId}:confirm-mold': ['P-02-03'],
  // W/O 마감 상세의 일자별 실적 — 상세·누계를 보는 마감(`W-02-05`)·진행현황(`W-02-08`) 화면과 같은 권한(장부 P-122).
  'GET /production/work-orders/{workOrderId}/daily-results': ['W-02-05', 'W-02-08'],
  // 최종 마감(피처 017 · omf-all-around#363) — 관리웹 계정만. 단말은 이 오퍼레이션을 쓸 수 없다(단말 목록에 없다).
  'POST /production/work-orders/{workOrderId}:finalize': ['W-02-05-FINAL'],
  // 최종 마감 화면의 안내 — W/O 마감 화면(W-02-05)이 조회한다.
  // W/O 진행현황(W-02-08) 상세의 자재 · 마감 탭도 같은 대조를 읽는다(사용자 결정 2026-12-25 · omf-mes-client#2728).
  'GET /production/work-orders/{workOrderId}/final-close-preview': ['W-02-05', 'W-02-08'],
  // 최종 마감 소모 조정(피처 020 · omf-all-around#370) — 관리웹 최종 마감 구역(조회 W-02-05 · 등록·취소 W-02-05-FINAL)과
  // POP 반납 처리(P-02-16 · 현장 반납만 — 서비스가 종류를 가른다). POP 단말은 계정 권한이 아니라 단말 공정 매핑 can_return_material 로 연다.
  // P-02-17(작업 이력)의 「반납」 탭이 `workHistory=true&kind=FIELD_RETURN` 으로 읽는다(사용자 결정 2026-12-09).
  'GET /production/work-orders/{workOrderId}/close-adjustments': ['W-02-05', 'P-02-17'],
  'POST /production/work-orders/{workOrderId}/close-adjustments': ['W-02-05-FINAL', 'P-02-16'],
  // 조정안 한 번에 등록(개편 ④b · 사용자 결정 2026-12-12) — 채움·투입 확인이라 최종 마감 권한만.
  'POST /production/work-orders/{workOrderId}/close-adjustments:batch': ['W-02-05-FINAL'],
  'POST /production/work-orders/{workOrderId}/close-adjustments/{adjustmentId}:cancel': ['W-02-05-FINAL', 'P-02-16'],
  // 이관 예정 확정(C안 · 사용자 결정 2026-12-10) — POP 「남은 자재」 단계 [마침]. 넘김 등록과 같은 사람(서비스가 P-02-16 만인 계정을 막는다).
  'POST /production/work-orders/{workOrderId}/transfer-plans:settle': ['W-02-05-FINAL', 'P-02-16'],
  // W/O 출고 LOT — 최종 마감 LOT 표(W-02-05)·POP 투입 미투입 목록(P-02-03)·반납 처리(P-02-16).
  'GET /production/work-orders/{workOrderId}/issued-lots': ['W-02-05', 'P-02-03', 'P-02-16'],
  // 넘김을 받을 수 있는 W/O — 넘김 등록 화면(최종 마감 구역 W-02-05 · POP 반납 처리 P-02-16)이 읽는다.
  'GET /production/work-orders/{workOrderId}/transfer-targets': ['W-02-05', 'P-02-16'],
  // 반제품 후보(피처 018 · omf-all-around#365) — 관리웹 최종 마감 구역의 반제품 투입 확인(W-02-05)과 POP 「반제품 목록에서 고르기」(P-02-03).
  // POP 단말은 그 W/O 공정 매핑 can_input_material 로 연다(terminal-read-policy).
  'GET /production/work-orders/{workOrderId}/wip-candidates': ['W-02-05', 'P-02-03'],
  // 투입 미리 판정(사용자 결정 2026-12-16) — 투입 등록(POST material-consumptions)과 같은 사람.
  'GET /production/work-orders/{workOrderId}/input-check': ['P-02-03', 'P-02-11', 'P-02-12'],
  // 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — 실적 등록·정정과 같은 사람.
  'GET /production/work-orders/{workOrderId}/result-check': ['P-02-03', 'P-02-04', 'P-02-12', 'P-04-03'],
  // 관리자 반제품 투입 확인(피처 018 FR-008b) — 최종 마감 권한. 단말은 부를 수 없다(단말 목록에 없다).
  'POST /production/work-orders/{workOrderId}/wip-inputs': ['W-02-05-FINAL'],

  // `P-05-02` 비가동 실적 입력 — 요구서 §3은 등록·종료만 적어 수정이 도출되지 않았다.
  // 같은 화면이 자기 비가동 행의 사유·종료시각·고장 연결·메모를 편집한다(I-32 110 통보).
  'PUT /maintenance/downtimes/{downtimeId}': ['P-05-02'],

  // `W-05-03`·`W-05-06` 보전 실적 입력 — 두 화면이 같은 결과 자원을 만들고 마감 전
  // 편집한다. 요구서 §3은 등록만 적어 PUT이 도출되지 않았지만 계약은 403을 선언했다.
  'PUT /maintenance/results/{maintenanceResultId}': ['W-05-03', 'W-05-06'],

  // `M-01-10` 재고이동·불량 반출 — 계약이 403 을 선언했는데 도출표에 없다(미등록이면 500 ·
  // `permission.guard.ts:47-53`). 계약 description 「도착 확정. 반출한 수량 이하만 받을 수
  // 있다. 근거: M-01-10 §5-6」 — 반출과 도착이 «한 화면의 두 단계」라 반출을 소유한 화면이
  // 도착도 소유한다.
  'POST /logistics/stock-transfers/{stockTransferId}:arrive': ['M-01-10'],
  // 반출 취소도 같은 화면이다 — 재고 이동 화면의 「반출 취소」 버튼(사용자 결정 2026-12-25).
  'POST /logistics/stock-transfers/{stockTransferId}:cancel': ['M-01-10'],

  // ⚠ 부르는 화면이 «0건»이다 — `M-01-10` §5-6 액션 7종에 라인 편집이 없다. 그래도 가드가
  // 등록을 요구한다(미등록이면 500 · 선례 `PUT /logistics/goods-issues/{id}/lines`). 소유자를
  // 이동 문서의 유일한 화면으로 둔다(결정 — 통보 123).
  'PUT /logistics/stock-transfers/{stockTransferId}/lines': ['M-01-10'],
  // 「지난번 반송의 교환품」 표시(사용자 결정 2026-12-25) — 이동을 보는 권한(M-01-10)과 그 반송의 반품 처분을 내는 화면(W-01-01 · W-03-10)이 고친다.
  'GET /logistics/stock-transfers/{stockTransferId}/replacement-candidates': ['M-01-10', 'W-01-01', 'W-03-10'],
  'PUT /logistics/stock-transfers/{stockTransferId}/replacements': ['M-01-10', 'W-01-01', 'W-03-10'],

  // `W-03-10` 처분 판정 처리 — ⭐ 도출 원천이 화면보다 «낡아» 한 줄도 안 도출된 자리다(그 화면은
  // DR-008 확정 3-A 로 2026-08-13 «신설»됐다). 그 결과 판정 저장이 `P-02-13`(POP · PQC) 하나만
  // 요구해 **정작 그 화면 담당자가 403 을 받았다**(계약 본문이 화면 코드를 직접 적었다). P-02-13 은
  // #293 에서 없앴다 — 지금은 이 줄만 남는다.
  // ⚠ 조회 셋은 계약이 403 을 «선언하지 않아» 오늘은 가드가 안 본다(`permission.guard.ts:40`).
  // // 결정 — 통보 181
  // ⭐ 「부적합 처분 관리」 메뉴를 없애고 처분을 IQC(W-01-01)·OQC(W-04-03) 판정 화면 안의 처분 상자로 옮겼다(omf-all-around#354).
  //   W-03-10 은 이미 그 권한을 받은 역할을 위해 남긴다.
  'POST /quality/nonconformances/{nonconformanceId}/disposition-decisions': ['W-01-01', 'W-03-10', 'W-04-03'],
  'GET /quality/nonconformances/{nonconformanceId}/disposition-decisions': ['W-01-01', 'W-03-10', 'W-04-03'],
  // 「불합격 처리 이력」 — 수입검사 불합격 건의 처분 · 반품 · 교환이 어디까지 갔는지(사용자 결정 2026-12-25). 처분을 내는 화면이 본다.
  'GET /quality/incoming-rejections': ['W-01-01', 'W-03-10'],
  'GET /quality/incoming-rejections/{nonconformanceId}': ['W-01-01', 'W-03-10'],
  'GET /quality/nonconformances': ['W-01-01', 'W-03-10', 'W-04-03'],
  'GET /quality/nonconformances/{nonconformanceId}': ['W-01-01', 'W-03-10', 'W-04-03'],
  // 재작업 W/O 발행도 같은 화면의 조작이다(omf-all-around#47 · 장부 P-33) — 생산 쪽 발행 경로는
  // `W-02-02`·`W-02-07` 이라 품질 담당이 403 을 받는다.
  'POST /quality/nonconformances/{nonconformanceId}:issue-rework-work-order': ['W-01-01', 'W-03-10', 'W-04-03'],

  // `M-01-12` 재생재 등록 — ⭐ 도출표가 `['M-01-01','M-01-02']`(입하 등록·LOT 발번)이라
  // **그 화면 권한만 가진 계정이 403** 을 받는다. 계약 본문·`plan-uiux.md:262` 가 둘 다
  // 이 오퍼레이션의 소유 화면을 `M-01-12` 로 적었다(「근거: M-01-12 §5-1·§5-3」).
  // ⛔ 도출표를 손으로 고치지 않는다 — `derive-map.py` 산출물이다. 두 표는 합집합으로 겹친다.
  // 결정 — I-17 R-3
  'POST /logistics/recycle-entries': ['M-01-12'],

  // `W-03-11` PQC 검사 등록·조회(설계 밖 관리웹 화면 · 장부 P-51) — 그 화면이 «스스로» PQC 판정을
  // 확정한다. 도출표에 있던 `P-02-13`(POP)은 #293 에서 없앴다. ⭐ 같은 화면이 부르는 조회(의뢰·회차·기준 항목·
  // 코드)는 계약에 403 이 없어 권한표가 보지 않으므로 적지 않는다.
  'POST /quality/inspection-results': ['W-03-11'],
  // 입하 LOT 검사의 작성중 결과 삭제(피처 005 §8 · omf-all-around#254) — IQC 판정 화면(W-01-01)이 결과 목록에서 지운다.
  'DELETE /quality/inspection-results/{inspectionResultId}': ['W-01-01'],
  // 출하 OQC 새 흐름(피처 010)의 작성중 결과 고치기 — 출하검사 판정(W-04-03) 결과 목록에서 고친다. 도출표의 W-01-01 과 합집합이다.
  'PUT /quality/inspection-results/{inspectionResultId}': ['W-04-03'],
  // 입하 LOT 검사의 판정 확정·확정 취소(피처 005 §8 · R-12·R-13) — 화면이 아니라 W-01-01 안의 동작 권한 W-01-15 만.
  // 결과 기록(W-01-01)만 가진 검사자는 확정·취소를 못 한다(US4-7).
  // 검사 대기 자재의 기준 최신판 확인·적용(사용자 요청).
  'GET /quality/inspection-requests/{inspectionRequestId}/plan-update': ['W-01-01'],
  'POST /quality/inspection-requests/{inspectionRequestId}:apply-latest-plan': ['W-01-01'],
  'POST /quality/inspection-requests/{inspectionRequestId}:confirm': ['W-01-15'],
  'POST /quality/inspection-requests/{inspectionRequestId}:cancel-confirm': ['W-01-15'],
  // 특채 저장(omf-all-around#84 · 장부 P-79) — 처분 판정 처리(W-03-10)가 그 부적합에서 만들고 바로 적용한다(omf-all-around#352).
  'POST /quality/concessions': ['W-01-01', 'W-03-10', 'W-04-03'],
  // 검사 문서 첨부(omf-all-around#58 · 장부 P-57) — IQC·OQC 판정 화면이 LOT·검사 결과에 시험성적서를 붙인다. PQC 화면 W-03-11 도
  // 검사 의뢰에 파일을 붙여 항목을 다 채우지 않고 확정한다(omf-all-around#493 — #107 의 「첨부 안 씀」 결정을 바꿨다).
  'POST /app/attachments': ['W-01-01', 'W-04-03', 'W-03-11'],
  // 검사 의뢰 첨부를 나중에 자재 관리 LOT 에 연결(omf-all-around#296) — 올리기와 같은 IQC·OQC 판정 화면.
  'POST /app/attachments/{attachmentId}:link-lots': ['W-01-01', 'W-04-03'],
  // 첨부 연결 LOT 바꾸기(omf-all-around#493) — 입하 LOT 검사 의뢰만 받으므로 IQC 판정 화면만.
  'POST /app/attachments:relink-lots': ['W-01-01'],
  // 웹 입고 관리(W-01-09)의 「라인 표에서 바로 입하」가 `:per-line` 을 부르고 단추는 웹 입하 등록 W-01-03 으로 선다 — `:per-line` 은
  // 입하 등록과 같은 권한이다(장부 P-117). W-01-03 은 이미 `:split` 으로 보통 입하를 만들 수 있어 새로 생기는
  // 힘은 없다(사용자 결정 2026-10-27).
  'POST /logistics/inbound-receipts': ['W-01-03'],
  'POST /logistics/inbound-receipts:per-line': ['M-01-01', 'W-01-03'],
  // ERP 받기 표별 상태·ERP 창고는 연계 메시지 목록과, 「지금 읽기」는 일괄 재처리와 같은 화면의 일이다(장부 P-81 · P-147) —
  // 두 오퍼레이션의 권한(도출표 ∪ 수동표)을 그대로 옮긴다.
  // ERP 목록 세 화면(입고 관리 W-01-09 · 작업계획 W-02-01 · 출하작업지시 생성 W-04-01)의 「ERP 새로고침」도 같은 두 주소를 쓴다 —
  // 지금 읽기는 그 화면의 표만 돌린다(`ERP_SYNC_RUN_SCREEN_TABLES` · 클라이언트 요청 2026-12-10).
  'GET /integration/erp-sync/tables': ['W-01-09', 'W-02-01', 'W-02-06', 'W-04-01', 'W-06-06', 'W-06-09', 'W-06-10', 'W-06-12'],
  'POST /integration/erp-sync/tables/{interfaceCode}:run': ['W-01-09', 'W-02-01', 'W-04-01', 'W-06-10'],
  'GET /integration/erp-sync/warehouses': ['W-02-06', 'W-06-06', 'W-06-09', 'W-06-10', 'W-06-12'],
  // 외자 발주의 통관번호 받아오기(장부 P-143) — 「ERP 연동 현황·이력 > 구매 발주」의 단추다. 같은 화면(W-06-10)의 일괄 재처리와 같다.
  // 입고 관리(W-01-09)의 외자 발주 라인 표와 입고 마감(W-01-16)의 최종 마감 창에도 같은 단추를 둔다(사용자 결정 2026-12-14).
  // 여럿 받은 후보에서 하나를 고르는 것도 같은 세 화면의 일이다.
  'POST /integration/erp-sync/purchase-orders/{purchaseOrderId}/customs-clearances:fetch': ['W-01-09', 'W-01-16', 'W-06-10'],
  'PUT /integration/erp-sync/purchase-order-lines/{purchaseOrderLineId}/customs-clearance': ['W-01-09', 'W-01-16', 'W-06-10'],
  // 입하 줄 ↔ P/O 라인 배정(장부 P-115) — 배정은 초과 입하 분리 화면(W-01-03)의 일이다(`:split` 과 같은 화면).
  'GET /logistics/inbound-unallocated': ['W-01-03'],
  'GET /logistics/inbound-receipt-lines/{inboundReceiptLineId}/allocation-candidates': ['W-01-03'],
  'POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/allocations': ['W-01-03'],
  'DELETE /logistics/inbound-receipt-lines/{inboundReceiptLineId}/allocations/{inboundReceiptPoAllocationId}': ['W-01-03'],
  // 입고 기본값(장부 P-150) — 입고 칸을 채우는 사람과 같은 권한이다(`POST /logistics/goods-receipts` 의 권한 그대로).
  'GET /logistics/goods-receipts:defaults': ['M-04-04', 'W-01-10', 'W-04-06'],
  // 공급사·품목 기본 정보(피처 005 research R-19·R-26 · omf-all-around#254) — W-06-25 가 이 표의 마스터를 소유한다.
  // 자재 관리 LOT 발행 화면(POP P-01-01 · 관리웹 W-01-14)은 기본값을 읽기만 한다.
  'GET /mdm/supplier-item-defaults': ['W-06-25', 'P-01-01', 'W-01-14'],
  'POST /mdm/supplier-item-defaults': ['W-06-25'],
  'PUT /mdm/supplier-item-defaults/{supplierItemDefaultId}': ['W-06-25'],
  'DELETE /mdm/supplier-item-defaults/{supplierItemDefaultId}': ['W-06-25'],
  // 교대 관리(omf-all-around#318) — 설계 밖 기준정보 화면 W-06-26 이 공장별 교대(주간·야간)를 등록·수정·중지한다.
  // 목록(`GET /mdm/shifts`)은 4M 자원배정도 읽는 조회라 403 이 없다 — 여기 두지 않는다.
  'POST /mdm/shifts': ['W-06-26'],
  'PUT /mdm/shifts/{shiftId}': ['W-06-26'],
  'POST /mdm/shifts/{shiftId}:deactivate': ['W-06-26'],
  'POST /mdm/shifts/{shiftId}:activate': ['W-06-26'],
  // XRF 재질별 한도(사용자 결정 2026-12-17) — 설계 밖 기준정보 화면 W-06-27 이 재질과 원소별 상한을 관리한다.
  // 목록 · 상세는 검사 기준 편집도 재질을 고르려고 읽는 조회라 403 이 없다 — 여기 두지 않는다.
  'POST /quality/xrf-materials': ['W-06-27'],
  'PUT /quality/xrf-materials/{xrfMaterialId}': ['W-06-27'],
  'POST /quality/xrf-materials/{xrfMaterialId}:deactivate': ['W-06-27'],
  'POST /quality/xrf-materials/{xrfMaterialId}:activate': ['W-06-27'],
};

