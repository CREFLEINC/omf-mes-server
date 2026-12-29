import { randomBytes, scrypt } from 'node:crypto';

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/**
 * 기준정보 공통코드 시드.
 *
 * baseline 마이그레이션(정본 물리 모델)이 이미 OPERATION_POLICY·INVENTORY_STATUS를
 * 넣어 두므로, 여기서는 업무 도메인 코드만 추가한다.
 * 코드 체계 근거: research/2026-07-03-개념데이터모델-v2-요구사항통합.md §1
 */
interface CodeValueSeed {
  code: string;
  codeName: string;
  nameVi?: string;
  order: number;
}

interface CodeGroupSeed {
  groupCode: string;
  groupName: string;
  values: CodeValueSeed[];
  /** 참이면 값에 서버 동작·화면 분기가 걸려 고객이 값을 더하거나 지울 수 없다(공유계약 G-31 · 이슈 #62). */
  isSystemOwned?: boolean;
  /**
   * 이 그룹에서 물러난 코드. 지우지 않고 is_active=false로 내린다 — 코드값을 가리키는
   * FK가 물리에 0건이라 행을 지우면 그 문자열을 담고 있던 업무 행이 조용히 갈 곳을 잃는다.
   */
  retired?: string[];
}

const SEED: CodeGroupSeed[] = [
  {
    // 코드 사전 CD-ITEM-TYPE. 옛 RAW/SEMI/FG/MDSE 는 마이그레이션 20260904130000 이 제자리에서
    // 개명했고, 사전에 없는 DEV(개발품)는 내린다. ⛔ 예비품은 여기 넣지 않는다(QA #7).
    groupCode: 'ITEM_TYPE',
    groupName: '품목구분',
    values: [
      { code: 'RAW_MATERIAL', codeName: '원자재', order: 10 },
      { code: 'SEMI_FINISHED', codeName: '반제품', order: 20 },
      { code: 'FINISHED', codeName: '제품', order: 30 },
      { code: 'MERCHANDISE', codeName: '상품', order: 40 },
      // ERP 품목계정 35. 원자재에 합치면 ERP 로 돌려보낼 때 구분을 잃는다.
      { code: 'SUBSIDIARY_MATERIAL', codeName: '부자재', order: 50 },
    ],
    retired: ['DEV'],
  },
  {
    // DDL 주석이 값을 명시한다: line_type_code = LINE | WORK_AREA
    groupCode: 'LINE_TYPE',
    groupName: '라인 유형',
    isSystemOwned: true,
    values: [
      { code: 'LINE', codeName: '라인', order: 10 },
      { code: 'WORK_AREA', codeName: '작업구역', order: 20 },
    ],
  },
  {
    // ⛔ 관리웹은 단말 마스터에 등록하지 않는다(계약 Terminal.terminalTypeCode). 시스템 소유 — 고객이 늘리지 않는다.
    // TRACKING_SYSTEM 은 마이그 20261116090000 과 같은 줄이다(배포는 시드를 안 돌린다).
    groupCode: 'TERMINAL_TYPE',
    groupName: '단말 유형',
    isSystemOwned: true,
    values: [
      { code: 'POP', codeName: 'POP 단말', order: 10 },
      { code: 'MOBILE', codeName: '모바일 스캐너', order: 20 },
      { code: 'TRACKING_SYSTEM', codeName: '추적 시스템 연동', order: 30 },
    ],
    retired: ['ADMIN_WEB'],
  },
  {
    // 가동 상태. ⛔ is_active(켬/끔)와 다른 축이고 폐기는 재발급이 담당한다(W-CO-06 §5-4) —
    // 그래서 점검중·폐기 값이 없다. 옛 NORMAL 은 마이그레이션 20260904130000 이 RUNNING 으로 개명했다.
    groupCode: 'TERMINAL_STATUS',
    groupName: '단말 상태',
    isSystemOwned: true,
    values: [
      { code: 'RUNNING', codeName: '가동', order: 10 },
      { code: 'STOPPED', codeName: '정지', order: 20 },
    ],
    retired: ['MAINTENANCE', 'DISPOSED'],
  },
  {
    // ⛔ 이름도 뜻도 갈렸다. 예전 USER_STATUS 는 「계정 상태」였는데, 계정을 쓸 수 있는가는
    // app_user.is_active 가 정하는 것으로 축이 갈렸다(계약 AppUser.statusCode · 설계 확정
    // 2026-09-01 · W-CO-02 §8-4). 남은 축은 «인사» 상태이고, 계약이 그 값 목록을
    // codeGroupCode=APP_USER_STATUS 로 부른다. 재직에 ACTIVE 를 쓰지 않는다 — 사용 여부와
    // 같은 낱말이면 두 축이 다시 섞인다(CD-APP-USER-STATUS · 마이그레이션 20260904120000).
    groupCode: 'APP_USER_STATUS',
    groupName: '사용자 인사 상태',
    values: [
      { code: 'EMPLOYED', codeName: '재직', order: 10 },
      { code: 'ON_LEAVE', codeName: '휴직', order: 20 },
      { code: 'RESIGNED', codeName: '퇴사', order: 30 },
    ],
  },
  {
    // 계측기 계열이 INSTRUMENT_TYPE 으로 분리되면서 이 그룹은 설비 계열만 남는다.
    // 우리 3값(MACHINE·INSPECTION·UTILITY)은 두 계열이 섞여 있던 것이라 전부 내린다.
    // INSPECTION 계열은 새로 세운 INSTRUMENT_TYPE 이 받는다.
    groupCode: 'EQUIPMENT_TYPE',
    groupName: '설비 유형',
    values: [
      { code: 'INJECTION_MOLDING', codeName: '사출기', order: 10 },
      { code: 'PRESS', codeName: '프레스', order: 20 },
      { code: 'WATER_HEATER', codeName: '온수기', order: 30 },
    ],
    retired: ['MACHINE', 'INSPECTION', 'UTILITY'],
  },
  {
    // 다섯을 둘로 줄인다. 설계가 이 컬럼을 «자산 수명주기» 축으로 확정했다 —
    // 운용 중인가 폐기됐는가 둘뿐이고, 점검중·고장은 상태가 아니라 사건이다
    // (maintenance.equipment_inspection · breakdown 이 담는다). 05-재검토 조치 13번.
    groupCode: 'EQUIPMENT_STATUS',
    groupName: '설비 자산 수명주기',
    isSystemOwned: true,
    values: [
      { code: 'IN_SERVICE', codeName: '운용', order: 10 },
      { code: 'DISPOSED', codeName: '폐기', order: 20 },
    ],
    retired: ['NEW', 'NORMAL', 'MAINTENANCE', 'BREAKDOWN'],
  },
  {
    // 축이 다르다. 우리 2값(INTERNAL·OUTSOURCED)은 외주 여부인데, 그 축은
    // planning.routing_operation.is_subcontract 가 따로 갖고 있다(실측 확인). 이 컬럼은
    // 공정을 «어떤 종류의 작업인지»로 분류하는 자리다 — 설계 4값이 그것이다.
    groupCode: 'PROCESS_TYPE',
    groupName: '공정 유형',
    values: [
      { code: 'MACHINING', codeName: '가공', order: 10 },
      { code: 'ASSEMBLY', codeName: '조립', order: 20 },
      { code: 'INSPECTION', codeName: '검사', order: 30 },
      { code: 'PACKAGING', codeName: '포장', order: 40 },
    ],
    retired: ['INTERNAL', 'OUTSOURCED'],
  },
  {
    groupCode: 'SERIAL_CONTROL_TYPE',
    groupName: '일련번호 관리방식',
    isSystemOwned: true,
    values: [
      { code: 'NONE', codeName: '미관리', order: 10 },
      { code: 'SERIAL', codeName: '개별 일련번호 관리', order: 20 },
    ],
  },
  {
    groupCode: 'FIFO_POLICY',
    groupName: '선출 정책',
    isSystemOwned: true,
    values: [
      { code: 'FIFO', codeName: '선입선출', order: 10 },
      { code: 'FEFO', codeName: '유효기간 임박 우선', order: 20 },
    ],
  },
  {
    groupCode: 'MANAGEMENT_LEVEL',
    groupName: '창고 관리수준',
    isSystemOwned: true,
    values: [
      { code: 'WAREHOUSE', codeName: '창고', order: 10 },
      { code: 'ZONE', codeName: '구역', order: 20 },
      { code: 'RACK', codeName: '랙', order: 30 },
      { code: 'CELL', codeName: '셀', order: 40 },
    ],
  },
  {
    // 위치의 «물리적 형태» 한 축 — 계층 깊이는 MANAGEMENT_LEVEL 이 따로 갖는다(CD-LOCATION-TYPE).
    // TEMP(M-01-07 임시) · HOPPER(M-01-09) · DEFAULT(M-01-04 흡수용)는 화면이 판정에 쓰는 값이다.
    // 옛 ZONE/CELL/DOCK 은 사전에 대응값이 없어 내린다 — 기존 위치 행은 그대로 둔다.
    groupCode: 'LOCATION_TYPE',
    groupName: '로케이션 유형',
    values: [
      { code: 'RACK', codeName: '랙', order: 10 },
      { code: 'FLOOR', codeName: '평치', order: 20 },
      { code: 'TEMP', codeName: '임시', order: 30 },
      { code: 'HOPPER', codeName: '호퍼', order: 40 },
      { code: 'DEFAULT', codeName: '기본', order: 50 },
    ],
    retired: ['ZONE', 'CELL', 'DOCK'],
  },
  {
    // 위치 계층의 단계 — 서버가 상위를 보고 정한다(장부 P-154). 마이그 `20261029150000_location_level` 도 같은 값을 넣는다.
    groupCode: 'LOCATION_LEVEL',
    groupName: '위치 단계',
    isSystemOwned: true,
    values: [
      { code: 'ZONE', codeName: '구역', order: 10 },
      { code: 'RACK', codeName: '랙', order: 20 },
      { code: 'LEVEL', codeName: '층', order: 30 },
      { code: 'CELL', codeName: '셀', order: 40 },
    ],
  },
  {
    groupCode: 'QUALITY_ZONE',
    groupName: '품질구역',
    values: [
      { code: 'AVAILABLE', codeName: '가용', order: 10 },
      { code: 'INSPECTION', codeName: '검사대기', order: 20 },
      { code: 'HOLD', codeName: '보류', order: 30 },
      { code: 'QUARANTINE', codeName: '격리', order: 40 },
    ],
  },
  {
    // 뜻은 겹치나 코드 문자열이 다르다 — NORMAL→ROOM_TEMPERATURE ·
    // COLD→REFRIGERATED · HAZARD→HAZARDOUS. 설계 표기를 따르고 옛 코드는 내린다.
    // MOISTURE_CONTROLLED 가 늘었다.
    groupCode: 'STORAGE_CONDITION',
    groupName: '보관 조건',
    values: [
      { code: 'REFRIGERATED', codeName: '냉장', order: 10 },
      { code: 'FROZEN', codeName: '냉동', order: 20 },
      { code: 'ROOM_TEMPERATURE', codeName: '상온', order: 30 },
      { code: 'MOISTURE_CONTROLLED', codeName: '방습', order: 40 },
      { code: 'HAZARDOUS', codeName: '위험물', order: 50 },
    ],
    retired: ['NORMAL', 'COLD', 'HAZARD'],
  },
  {
    /**
     * mdm.warehouse.warehouse_type_code — 2026-09-01 설계 회신이 6종으로 확정했다.
     *
     * DEFECT는 유형이 아니라 축이라 mdm.warehouse.is_defect(#47)로 옮겼다. 자재 불량창고와
     * 제품 불량창고가 모두 성립하는데 유형 칸이 하나뿐이라 유형에 두면 둘 중 하나를 버려야
     * 한다(DR-012 3-C). 유형에도 남기면 같은 뜻이 두 곳에 표현돼 축 섞임이 재발한다.
     *
     * REWORK(재작업창고)는 내렸다가 2026-12-23 다시 세웠다 — OQC 불합격 LOT 을 받는 창고다(omf-all-around#523 · 사용자 결정).
     * is_defect로 두면 폐기요청 화면(W-01-06)의 불량창고 선택이 오염되므로 유형으로 가른다.
     * 마이그레이션 `20261223120000_rework_warehouse_type` 도 같은 값을 세운다.
     *
     * SPARE_PART는 신설이다. goods_issue.source_warehouse_id가 NOT NULL로 mdm.warehouse를
     * 가리키므로 예비품 창고도 창고 마스터의 한 행이다 — mdm.spare_part는 *부품 품목*
     * 마스터이지 창고가 아니다(보전 화면 §3-3).
     *
     * 2026-09-03 코드 사전(CD-WAREHOUSE-TYPE)이 MATERIAL·PRODUCT·SPARE_PART·GENERAL 넷으로
     * 닫았다. 잠정으로 쓰던 SEMI_FINISHED·MERCHANDISE·PRODUCTION 은 대응값이 없어 내린다 —
     * 등록부라 고객이 필요하면 W-06-06 에서 다시 세운다. 기존 창고 행의 문자열은 그대로 둔다.
     *
     * PRODUCTION(생산창고)은 2026-11-25 다시 세웠다 — 생산 창고 판정이 부서 연결에서 이 유형으로 옮겼다(사용자 결정).
     * 동작이 이 글자에 걸리므로 마이그레이션 `20261125180000_production_warehouse_type` 도 같은 값을 세운다.
     */
    groupCode: 'WAREHOUSE_TYPE',
    groupName: '창고유형',
    values: [
      { code: 'MATERIAL', codeName: '자재창고', order: 10 },
      { code: 'PRODUCT', codeName: '제품창고', order: 20 },
      { code: 'SPARE_PART', codeName: '예비품창고', order: 30 },
      { code: 'GENERAL', codeName: '일반창고', order: 40 },
      { code: 'PRODUCTION', codeName: '생산창고', order: 50 },
      // 재공창고 — 실적이 생산 LOT 재고를 잡는 자리(사용자 결정 2026-12-08 · 마이그레이션 `20261208190000_in_process_warehouse_type`).
      { code: 'IN_PROCESS', codeName: '재공창고', order: 60 },
      { code: 'REWORK', codeName: '재작업창고', order: 70 },
    ],
    retired: ['SEMI', 'MDSE', 'DEFECT', 'SEMI_FINISHED', 'MERCHANDISE'],
  },
  {
    // BOM·Routing·검사기준은 개정(Rev) 단위로 살아 있다 — 상태축이 곧 개정 수명주기다.
    // ⛔ 시스템 소유 — 편집 가부가 이 값에 걸려 있어 고객이 지우면 잠금이 조용히 안 걸린다
    // (계약 Routing.statusCode). 옛 이름 REVISION_STATUS·값 ACTIVE 는 마이그레이션
    // 20260904110000 이 제자리에서 개명했다.
    groupCode: 'MASTER_VERSION_STATUS',
    groupName: '마스터 버전 상태',
    isSystemOwned: true,
    values: [
      { code: 'DRAFT', codeName: '작성중', order: 10 },
      { code: 'CONFIRMED', codeName: '확정', order: 20 },
      { code: 'OBSOLETE', codeName: '폐기', order: 30 },
    ],
  },
  {
    // v2에서 required_completion_rate를 뺐으므로 선후행 관계는 유형만 남는다. 옛 이름
    // DEPENDENCY_TYPE 은 마이그레이션 20260904140000 이 개명했다(CD-ROUTING-OPERATION-DEPENDENCY-TYPE).
    groupCode: 'ROUTING_OPERATION_DEPENDENCY_TYPE',
    groupName: '공정 선후관계 유형',
    isSystemOwned: true,
    values: [
      { code: 'FINISH_TO_START', codeName: '선행 완료 후 착수', order: 10 },
      { code: 'START_TO_START', codeName: '동시 착수', order: 20 },
      { code: 'FINISH_TO_FINISH', codeName: '동시 완료', order: 30 },
      { code: 'START_TO_FINISH', codeName: '선행 착수 후 완료', order: 40 },
    ],
  },
  {
    // 축이 통째로 바뀐다. 우리 4값(EVERY_LOT·FIRST_MIDDLE_LAST·SELF·PERIODIC)은
    // 「얼마나 자주」였는데 설계 8값은 「무엇이 검사를 촉발하나」다. 같은 컬럼에 다른 축을
    // 담고 있었다. 우리 값은 하나도 살아남지 않는다.
    groupCode: 'INSPECTION_FREQUENCY',
    groupName: '검사 주기',
    values: [
      { code: 'WORK_ORDER', codeName: '매 MES W/O', order: 10 },
      { code: 'PRODUCTION_LOT', codeName: '매 생산 LOT', order: 20 },
      { code: 'MATERIAL_LOT', codeName: '매 자재 LOT', order: 30 },
      { code: 'SHIFT', codeName: '근무조별', order: 40 },
      { code: 'TIME_INTERVAL', codeName: '일정 시간별', order: 50 },
      { code: 'QUANTITY_INTERVAL', codeName: '일정 생산수량별', order: 60 },
      { code: 'EQUIPMENT_MOLD_CHANGE', codeName: '설비·금형 변경 시', order: 70 },
      { code: 'USER_REQUEST', codeName: '사용자 요청 시', order: 80 },
    ],
    retired: ['EVERY_LOT', 'FIRST_MIDDLE_LAST', 'SELF', 'PERIODIC'],
  },
  {
    // inspection_plan_version.frequency_interval_value의 단위 — 두 축(시간·수량)으로 닫았다
    // (CD-INSPECTION-FREQUENCY-INTERVAL-UOM · 2026-09-03). 기준단위(uomCode)와 다른 축이다.
    // 옛 이름 FREQUENCY_INTERVAL_UOM 과 QTY 는 마이그레이션 20260904140000 이 개명했다.
    groupCode: 'INSPECTION_FREQUENCY_INTERVAL_UOM',
    groupName: '검사 주기 단위',
    isSystemOwned: true,
    values: [
      { code: 'HOUR', codeName: '시간', order: 10 },
      { code: 'QUANTITY', codeName: '수량', order: 20 },
    ],
    retired: ['MINUTE', 'SHIFT'],
  },
  {
    groupCode: 'CALIBRATION_RESULT',
    groupName: '검교정 결과',
    values: [
      { code: 'PASS', codeName: '적합', order: 10 },
      { code: 'ADJUSTED', codeName: '조정 후 적합', order: 20 },
      { code: 'FAIL', codeName: '부적합', order: 30 },
    ],
  },
  {
    /**
     * work_order.status_code — 2026-09-01 설계 회신 확정 9값.
     *
     * ⚠ 이 그룹은 우리가 근거 없이 값을 만들어 뒀던 자리다. 계약 7벌에 그룹명도 값 enum도
     * 0건인데 7값이 들어가 있었고, 설계팀이 '확정된 적 없으니 임의로 만들지 말라'고 통지한
     * 뒤에야 드러났다. 아래가 확정본이며 우리 7값을 대체한다.
     *
     * 바뀐 것은 셋이다 — HOLD를 SUSPENDED로 갈고 CONFIRMED·BLOCKED를 더한다. 설계 정본의
     * '8종' 표기가 BLOCKED를 떨어뜨린 것이 그동안 문서끼리 어긋난 원인이었고, 설계팀이
     * 아홉으로 정정하며 클라이언트팀에도 같은 값을 보냈다.
     *
     * ⛔ '확정 대기'는 저장하는 상태 값이 아니다. 화면 용어이고 실제 게이트는 '배포 시각
     * 없음 AND 계획 자원 배정 1건 이상 AND 4M 유효성 차단 0건'이라 서버가 질의로 판정한다.
     *
     * 낱말 여섯(PLANNED·RELEASED·IN_PROGRESS·COMPLETED·CANCELLED·BLOCKED)이 다른 그룹에도
     * 있다. code_value가 그룹 FK를 갖고 화면이 그룹을 지정해 받으므로 저장·조회가 갈린다 —
     * 설계 회신이 이 겹침을 알고 확정한 것이다.
     */
    groupCode: 'WORK_ORDER_STATUS',
    groupName: 'MES W/O 상태',
    isSystemOwned: true,
    values: [
      { code: 'PLANNED', codeName: '편성', order: 10 },
      { code: 'CONFIRMED', codeName: '확정', order: 20 },
      { code: 'RELEASED', codeName: '배포', order: 30 },
      { code: 'IN_PROGRESS', codeName: '진행', order: 40 },
      { code: 'SUSPENDED', codeName: '중단', order: 50 },
      { code: 'COMPLETED', codeName: '완료', order: 60 },
      { code: 'CLOSED', codeName: '마감', order: 70 },
      { code: 'CANCELLED', codeName: '취소', order: 80 },
    ],
    // ⛔ 진행불가(BLOCKED)는 상태가 아니라 확정 게이트다 — 사전이 8종으로 닫았다(CD-WORK-ORDER-STATUS).
    retired: ['HOLD', 'BLOCKED'],
  },
  {
    // work_session.status_code — 한 작업지시를 실제로 돌린 구간. A-25 전이표가 뜻을 정했다:
    // START·RESUME→RUNNING · STOP→STOPPED · END→ENDED. ⛔ 시스템 소유 — 전이 액션이 값을
    // 정하므로 고객이 늘리면 갈 곳 없는 값이 생긴다. 옛 OPEN/PAUSED/CLOSED 는 마이그레이션
    // 20260904130000 이 제자리에서 개명했다.
    groupCode: 'WORK_SESSION_STATUS',
    groupName: '작업세션 상태',
    isSystemOwned: true,
    values: [
      { code: 'RUNNING', codeName: '진행', order: 10 },
      { code: 'STOPPED', codeName: '중단', order: 20 },
      { code: 'ENDED', codeName: '종료', order: 30 },
    ],
  },
  {
    // PAUSE 를 STOP 으로 갈고 CONTROL_OVERRIDE 를 더한다. 계약이 STOP 을 쓴다 —
    // 「세션의 status_code 를 「중단」으로 옮기는 것은 events 의 eventTypeCode=STOP 이다」.
    // ⚠ 이 그룹은 시스템 소유다. 값에 따라 세션 상태·사유 필수 여부가 갈린다.
    groupCode: 'WORK_SESSION_EVENT_TYPE',
    groupName: '작업세션 사건 유형 ⛔ **시스템 소유 · 고객 편집 불가**',
    isSystemOwned: true,
    values: [
      { code: 'START', codeName: '시작', order: 10 },
      { code: 'STOP', codeName: '중단', order: 20 },
      { code: 'RESUME', codeName: '재개', order: 30 },
      { code: 'END', codeName: '종료', order: 40 },
      { code: 'CONTROL_OVERRIDE', codeName: '통제 우회', order: 50 },
      // 관리웹 강제 종료 — 마이그 20261022150000 에도 같은 줄이 있다.
      { code: 'FORCE_END', codeName: '강제 종료', order: 60 },
    ],
    retired: ['PAUSE'],
  },

  // ── 2026-09-01 설계 개정 반영 (#62 · #63 회신) ──────────────────────────────
  // 아래 10그룹은 설계 회신이 값을 확정했거나, 저장 컬럼이 이미 있는데 시드가 비어
  // 있던 자리다. 저장 컬럼이 아직 없는 셋(SHIPMENT_TIME_SLOT·LOT_LIFECYCLE_STATUS·
  // LOT_STATUS_TRANSITION)은 후속 마이그레이션이 컬럼을 세운다 — 코드값은 컬럼과
  // 독립이라 먼저 넣어도 무해하고, 값이 한자리에 모여 있는 편이 대조하기 낫다.

  {
    // logistics.goods_issue.issue_type_code — 2026-08-31 사용자 확정.
    //
    // ⛔ 폐기는 출고 *유형*이 아니라 기타출고의 *사유*다. issue_type_code=OTHER로 두고
    //    reason_code로 가른다 — 승인 게이트도 유형이 아니라 사유를 보고 건다.
    groupCode: 'ISSUE_TYPE',
    groupName: '출고 유형',
    values: [
      { code: 'PRODUCTION', codeName: '생산투입', order: 10 },
      { code: 'SUPPLIER_RETURN', codeName: '공급사반품', order: 20 },
      { code: 'SHIPMENT', codeName: '출하', order: 30 },
      { code: 'OTHER', codeName: '기타출고', order: 40 },
    ],
  },
  {
    // logistics.goods_receipt.receipt_type_code — 2026-08-31 사용자 확정.
    groupCode: 'RECEIPT_TYPE',
    groupName: '입고 유형',
    values: [
      { code: 'MATERIAL', codeName: '자재입고', order: 10 },
      { code: 'PRODUCT', codeName: '제품입고', order: 20 },
      { code: 'RETURN', codeName: '반품입고', order: 30 },
      { code: 'TRANSFER', codeName: '창고간이동입고', order: 40 },
    ],
  },
  {
    // logistics.goods_receipt.reason_code — 고객이 운영 중에 설정하는 마스터다(G-31).
    // 아래는 개발 시드일 뿐 확정 목록이 아니다. 설계 회신이 한글 라벨만 확정했고 영문
    // 코드는 우리 명명에 맡겼다.
    groupCode: 'GOODS_RECEIPT_REASON',
    groupName: '입고 사유',
    values: [
      { code: 'CUSTOMER_RETURN', codeName: '고객반품', order: 10 },
      { code: 'CLAIM', codeName: '클레임', order: 20 },
      { code: 'SUPPLIER_REPLACEMENT', codeName: '공급사대체입고', order: 30 },
      { code: 'REWORK_RETURN', codeName: '재작업후재입고', order: 40 },
    ],
  },
  {
    // logistics.inbound_variance.variance_type_code
    //
    // ⚠ 수량 *초과*는 이 그룹을 쓰지 않는다 — inbound_receipt.exception_type_code에
    //   OVER_DELIVERY로 따로 간다(#62).
    groupCode: 'INBOUND_VARIANCE_TYPE',
    groupName: '입하 차이 유형',
    isSystemOwned: true,
    values: [
      { code: 'SHORTAGE', codeName: '수량 부족', order: 10 },
      { code: 'ITEM_MISMATCH', codeName: '품목 불일치', order: 20 },
      { code: 'UNREGISTERED_ITEM', codeName: '미등록 품목', order: 30 },
    ],
  },
  {
    // trace.lot_hold.release_reason_code
    groupCode: 'LOT_HOLD_RELEASE_REASON',
    groupName: 'LOT 보류 해제 사유',
    values: [
      { code: 'RETEST_PASS', codeName: '재검사 합격', order: 10 },
      { code: 'RETEST_FAIL', codeName: '재검사 불합격', order: 20 },
      { code: 'INVESTIGATION_CLEARED', codeName: '조사 종결', order: 30 },
      { code: 'MANAGER_OVERRIDE', codeName: '관리자 직권 해제', order: 40 },
      // 처분 정상·선별 양품(omf-all-around#108 · 장부 P-63) — 마이그 20261020120000 에도 같은 줄이 있다.
      { code: 'DISPOSITION_NORMAL', codeName: '처분 정상(입고 가능)', order: 60 },
      // 특채 적용(omf-all-around#84) — 마이그 20261021100000 에도 같은 줄이 있다.
      { code: 'CONCESSION_APPROVED', codeName: '특채 승인', order: 70 },
      // 입하 등록 해제가 닫는 검사 대기 보류(피처 005 · omf-all-around#254) — 마이그 20261112150000 에도 같은 줄이 있다.
      { code: 'LOT_UNREGISTERED', codeName: '입하 등록 해제', order: 80 },
      // 재고 조정 반영이 수량 지정 보류를 남은 재고까지 줄인다(omf-all-around#451) — 마이그 20261207121000 에도 같은 줄이 있다.
      { code: 'STOCK_ADJUSTED', codeName: '재고 조정 감소', order: 90 },
      // 반품·폐기 처분이 수입검사 대기 보류를 닫는다 — 마이그 20261225020000 에도 같은 줄이 있다.
      { code: 'DISPOSITION_RETURN', codeName: '처분 반품', order: 100 },
      { code: 'DISPOSITION_SCRAP', codeName: '처분 폐기', order: 110 },
      // 창고 PDA 보류 등록 취소(사용자 결정 2026-12-25) — 마이그 20261225100000 에도 같은 줄이 있다.
      { code: 'REGISTRATION_CANCELLED', codeName: '등록 취소', nameVi: 'Hủy đăng ký tạm giữ', order: 120 },
    ],
  },
  {
    // logistics.material_issue_request.reason_code
    groupCode: 'MATERIAL_ISSUE_REQUEST_REASON',
    groupName: '출고 요청 사유',
    values: [
      { code: 'URGENT_WO_RESPONSE', codeName: '긴급 MES W/O 대응', order: 10 },
      { code: 'SHORTAGE_SUPPLEMENT', codeName: '부족분 보충', order: 20 },
      { code: 'DEFECT_REPLACEMENT', codeName: '불량 대체', order: 30 },
      { code: 'OTHER', codeName: '기타', order: 40 },
    ],
  },
  {
    // logistics.material_issue_request.close_reason_detail_code — 창고 보충 잔량 마감 사유(피처 004).
    // 고객이 늘린다. 마이그 20261105120000 에도 같은 줄이 있다(배포는 시드를 안 돌린다).
    groupCode: 'REPLENISHMENT_CLOSE_REASON',
    groupName: '창고 보충 잔량 마감 사유',
    values: [
      { code: 'STOCK_OUT', codeName: '자재 창고 결품', order: 10 },
      { code: 'SOURCE_ISSUE', codeName: '자재 창고 사정', order: 20 },
      { code: 'REQUEST_ERROR', codeName: '요청 착오', order: 30 },
      { code: 'OTHER', codeName: '기타', order: 40 },
    ],
  },
  {
    // 출하요청 시간대. 저장 컬럼은 후속 마이그레이션이 세우며, 기존
    // shipment_request.ship_time_slot_start/end 시각 범위를 이 코드가 대체한다.
    //
    // 시각 경계는 담지 않는다. 코드값은 슬롯을 가리키는 이름일 뿐이고 시각을 요구하는
    // 자리가 계약·화면 어디에도 없음을 설계팀이 전수 확인했다. 기존 CHECK가 end > start라
    // 야간 슬롯(자정 넘김)을 담지 못하던 결함도 이 전환으로 함께 사라진다.
    groupCode: 'SHIPMENT_TIME_SLOT',
    groupName: '출하 시간대',
    values: [
      { code: 'MORNING', codeName: '오전', order: 10 },
      { code: 'AFTERNOON', codeName: '오후', order: 20 },
      { code: 'NIGHT', codeName: '야간', order: 30 },
    ],
  },
  {
    // trace.lot.lifecycle_status_code — 저장 컬럼은 후속 마이그레이션이 세운다.
    //
    // ⛔ 품질 판정 축(trace.lot.status_code)과 *다른 축*이다. 한 이력에 섞지 않는다는 것이
    //    계약 명시 사항이고, 화면 스펙(W-03-01)에서 이 둘을 헷갈린 사고가 실제로 있었다.
    //    생산LOT 선발행과 자재 관리 LOT 대기·폐기(피처 005)에서 쓰고, 그 밖의 자재·제품 LOT은 null이다.
    //
    // ⚠ 그룹명 LOT_LIFECYCLE_STATUS는 우리가 지은 잠정 이름이다 — 공유계약 G-32 등록부에
    //   이 그룹이 없다. 값 셋은 2026-08-31 설계 회신(#50)이 확정한 것이다.
    groupCode: 'LOT_LIFECYCLE_STATUS',
    groupName: 'LOT 생명주기 상태',
    isSystemOwned: true,
    values: [
      { code: 'WAITING', codeName: '대기', order: 10 },
      { code: 'ACTIVE', codeName: '활성', order: 20 },
      { code: 'VOIDED', codeName: '폐번', order: 30 },
    ],
  },
  {
    // trace.lot_lifecycle_history.transition_code — 생명주기 축의 전이 셋.
    //
    // ⛔ 아래 LOT_STATUS_TRANSITION(품질 판정 축 C4~C15)과 «다른 축»이다. 계약이 두 축을
    //    한 이력에 섞지 말라고 못박았고 이력 표도 둘로 나뉜다 — 코드 그룹도 나눈다.
    //
    // ⚠ L3를 여는 것은 작업지시 취소 오퍼레이션 한 곳뿐이다. 사람이 화면에서 직접
    //   폐번하는 액션이 없어 이력 표에 '누가'를 담는 칸을 두지 않았다.
    //
    // ⚠ 그룹명 LOT_LIFECYCLE_TRANSITION은 우리가 지은 잠정 이름이다 — G-32 등록부에 없다.
    groupCode: 'LOT_LIFECYCLE_TRANSITION',
    groupName: 'LOT 생명주기 전이',
    isSystemOwned: true,
    values: [
      { code: 'L1', codeName: '대기 → 활성(첫 실적)', order: 10 },
      { code: 'L2', codeName: '대기 → 폐번(마감, 실적 없는 슬롯)', order: 20 },
      { code: 'L3', codeName: '활성 → 폐번(MES W/O 취소)', order: 30 },
      // 자재 관리 LOT 대기·폐기(피처 005 · omf-all-around#254) — 마이그 20261112090000 에도 같은 줄이 있다.
      { code: 'L4', codeName: '대기 → 활성(자재 입하 등록)', order: 40 },
      { code: 'L5', codeName: '대기 → 폐번(자재 관리 LOT 폐기)', order: 50 },
      { code: 'L6', codeName: '활성 → 대기(자재 입하 등록 해제)', order: 60 },
      // 피킹 봉지 되돌림(사용자 결정 2026-12-21) — 마이그 20261221130000 에도 같은 줄이 있다.
      { code: 'L7', codeName: '사용 중 → 폐번(피킹 봉지 되돌림)', order: 70 },
      // 생산 창고 OQC 가 뺀 불량 LOT(사용자 결정 2026-12-25) — 마이그 20261225150000 에도 같은 줄이 있다.
      { code: 'L8', codeName: '사용 중 → 폐번(OQC 판정 취소)', order: 80 },
    ],
  },
  {
    // trace.lot_status_event.transition_code — 저장 컬럼은 후속 마이그레이션이 세운다.
    //
    // 품질 판정 축의 전이 정본 9종이다. 판정 유입 경계·데이터 배선·경계 위임은 상태
    // 전이가 아니라 제외했다고 설계팀이 밝혔다(2026-09-01 회신 E-9).
    //
    // ⭐ 처분 판정 셋(C17~C19)은 «우리가 정했다» — 결정 · 통보 089 §1. 계약이 도착 상태는
    //    적었는데(quality-03품질.json:2460) 그것을 가리키는 코드가 9종에 없었다.
    // ⛔ 배포가 시드를 안 돌리므로 마이그 20260909010052 가 같은 세 값을 넣는다 — 여기와
    //    «둘 다» 있어야 한다(새 DB 는 이쪽이, 기존 DB 는 마이그가 채운다).
    //
    // ⚠ 그룹명 LOT_STATUS_TRANSITION은 우리가 지은 잠정 이름이다 — G-32 등록부에 없다.
    groupCode: 'LOT_STATUS_TRANSITION',
    groupName: 'LOT 상태 전이',
    isSystemOwned: true,
    values: [
      { code: 'C4', codeName: '판정 → Release(합격)', order: 10 },
      { code: 'C5', codeName: '판정 → 보류', order: 20 },
      { code: 'C6', codeName: '판정 → Hold(불합격)', order: 30 },
      { code: 'C7', codeName: '보류 → Release(재판정 합격)', order: 40 },
      { code: 'C8', codeName: '보류 → Hold(재판정 불합격)', order: 50 },
      { code: 'C9', codeName: 'Release → Hold(클레임·리콜·재판정)', order: 60 },
      { code: 'C10', codeName: '의심자재등록 → 보류', order: 70 },
      { code: 'C14', codeName: '판정 → PQC 검사 필요(합격판정개수 초과)', order: 80 },
      { code: 'C15', codeName: 'PQC 검사 필요 → Release(전수 재검 양품)', order: 90 },
      { code: 'C17', codeName: '처분 재작업 → 검사 대기', order: 100 },
      { code: 'C18', codeName: '처분 폐기 → 폐기', order: 110 },
      { code: 'C19', codeName: '처분 정상 → 정상', order: 120 },
      // ⭐ 재등록(I-23)은 «우리가 정했다» — 결정 · 통보 218(근거는 통보 089 `:69-70`).
      //    배포는 시드를 안 돌리므로 마이그레이션에도 같은 한 줄이 있다.
      { code: 'C20', codeName: '재등록 → 정상', order: 130 },
      // ⭐ 검사 비대상(omf-all-around#105) — 마이그 20261016090000 에도 같은 줄이 있다. C22(IQC 생략)는 #353 이 지웠다.
      { code: 'C21', codeName: '검사 비대상 → 정상', order: 140 },
      // 처분 선별(omf-all-around#108) — 마이그 20261020110000 에도 같은 줄이 있다. C21 은 #105 몫이다.
      { code: 'C23', codeName: '처분 선별 → 정상(양품)', order: 160 },
      { code: 'C24', codeName: '처분 선별 → 불량(불량분 분할)', order: 170 },
      // 특채 적용(omf-all-around#84) — 마이그 20261021100000 에도 같은 줄이 있다.
      { code: 'C25', codeName: '특채 승인 → 정상(조건부 사용)', order: 180 },
      // PQC 생략 허용(omf-all-around#119) — 마이그 20261021120000 에도 같은 줄이 있다. C25 는 #84(특채) 몫이다.
      { code: 'C26', codeName: 'PQC 생략 → 정상', order: 190 },
      // OQC 생략(omf-all-around#119) — 마이그 20261021130000 에도 같은 줄이 있다. C28(PQC 생략 결재)은 #353 이 지웠다.
      { code: 'C27', codeName: 'OQC 생략 → 정상', order: 200 },
      // 입하 LOT IQC(피처 005 · omf-all-around#254) — 마이그 20261112090000 에도 같은 줄이 있다.
      { code: 'C29', codeName: 'IQC 확정 취소 → 검사 대기', order: 220 },
      { code: 'C31', codeName: '입하 등록 해제 → 검사 대기', order: 240 },
      // 처분 반품(공급사로 돌려보냄) — 마이그 20261225020000 에도 같은 줄이 있다.
      { code: 'C32', codeName: '처분 반품 → 불량(반품 대기)', order: 250 },
      // 생산 창고 OQC 판정 취소(사용자 결정 2026-12-25) — 마이그 20261225040000 에도 같은 줄이 있다.
      { code: 'C33', codeName: 'OQC 판정 취소 → 정상', order: 260 },
      { code: 'C34', codeName: 'OQC 판정 취소 → 검사 대기', order: 270 },
      { code: 'C35', codeName: 'OQC 판정 취소 → 불량', order: 280 },
      // 공장간 이동 도착 검사 — 마이그 20261225050000 에도 같은 줄이 있다.
      { code: 'C36', codeName: '공장간 이동 도착 → 검사 대기', order: 290 },
      // 창고 PDA 보류 등록 취소(사용자 결정 2026-12-25) — 마이그 20261225100100 에도 같은 줄이 있다.
      { code: 'C37', codeName: '보류 등록 취소 → 정상', nameVi: 'Hủy tạm giữ → bình thường', order: 300 },
    ],
  },
  {
    // trace.lot.status_code — 품질 판정 축.
    //
    // 이 컬럼은 baseline부터 있었는데 값 집합이 어디에도 없었고, DEFAULT가 'ACTIVE'로
    // 박혀 있었다. 'ACTIVE'는 이 넷 중 어느 것도 아닌 생명주기 축의 어휘다 — 같은
    // 마이그레이션에서 DEFAULT를 없앴고, 여기서 실제 값 집합을 세운다.
    //
    // 값 표기는 공유계약 G-2가 정한 것을 그대로 쓴다.
    //
    // ⛔ '완료'·'미달 마감'·'폐번'은 이 축의 값이 아니다 — 완료는 trace.lot.completed_at
    //    (시각)이, 폐번은 lifecycle_status_code가 담는다.
    groupCode: 'LOT_STATUS',
    groupName: 'LOT 품질 판정',
    isSystemOwned: true,
    values: [
      { code: 'NORMAL', codeName: '정상', order: 10 },
      { code: 'INSPECTION_PENDING', codeName: '검사 대기', order: 20 },
      { code: 'DEFECTIVE', codeName: '불량', order: 30 },
      { code: 'SCRAPPED', codeName: '폐기', order: 40 },
    ],
  },
  {
    // 판정유형. 통제 속성(mdm.judgment_type_control)이 이 그룹의 코드값에 붙는다.
    //
    // ⛔ 값을 넣지 않는다 — 설계팀이 통제 속성 7칸 사양은 보냈으나 *판정유형 값 목록*
    //    자체는 아직 오지 않았다(2026-09-01 회신 E-1). 그룹만 세우는 이유는 후속
    //    마이그레이션이 code_value를 가리키는 표를 붙이기 때문이고, 지금 잠가 두어야
    //    목록이 오기 전에 고객이 임의 값을 넣지 못한다.
    //
    // 잠그는 근거: blocks_issue·blocks_shipment·blocks_picking이 출고·출하·피킹을 막고
    // requires_approval이 결재를 태운다 — G-31 마스터안전형이 아니다.
    groupCode: 'JUDGMENT_TYPE',
    groupName: '판정 유형',
    isSystemOwned: true,
    values: [],
  },

  // ── 계약 지정 코드 그룹 시드 (#45 · #46) ─────────────────────────────────
  // 계약이 codeGroupCode= 로 이름을 지정한 그룹 38개 중 시드가 비어 있던 자리다.
  // 값은 설계가 #45(29그룹 133값) · #46(13그룹 40값) 본문에 확정해 둔 것을 그대로 쓴다.
  // 이번 커밋은 «신설»만 담는다 — 이름이 겹치면서 값이 다른 7그룹은 별도 커밋이다.
  {
    groupCode: 'GOODS_ISSUE_REASON',
    groupName: '출고 사유',
    values: [
      { code: 'IQC_FAIL', codeName: 'IQC 불합격', order: 10 },
      { code: 'OVER_RECEIPT', codeName: '초과 입하', order: 20 },
      { code: 'DEFECT_AFTER_RECEIPT', codeName: '입고 후 하자', order: 30 },
      { code: 'WRONG_SHIPMENT', codeName: '오배송', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    groupCode: 'INBOUND_VARIANCE_REASON',
    groupName: '입하 차이 사유',
    values: [
      { code: 'DAMAGED', codeName: '파손', order: 10 },
      { code: 'MISLABELED', codeName: '라벨 오류', order: 20 },
      { code: 'SUPPLIER_MISSHIP', codeName: '공급사 오배송', order: 30 },
      { code: 'PACKAGING_DEFECT', codeName: '포장 불량', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    groupCode: 'INVENTORY_ADJUSTMENT_REASON',
    groupName: '재고조정 사유',
    values: [
      { code: 'COUNT_VARIANCE', codeName: '정기 실사 차이 조정', order: 10 },
      { code: 'TRANSPORT_DAMAGE', codeName: '운반 파손', order: 20 },
      { code: 'HOPPER_MEASUREMENT', codeName: '호퍼 실측 반영', order: 30 },
      { code: 'SYSTEM_ERROR_CORRECTION', codeName: '전산 오류 정정', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    groupCode: 'PUTAWAY_TASK_TEMPORARY_REASON',
    groupName: '임시 위치 적재 사유',
    values: [
      { code: 'NO_SPACE', codeName: '정위치 포화', order: 10 },
      { code: 'INSPECTION_HOLD', codeName: '검사 대기', order: 20 },
      { code: 'LOCATION_UNASSIGNED', codeName: '위치 미지정', order: 30 },
      { code: 'OTHER', codeName: '기타', order: 40 },
    ],
  },
  {
    groupCode: 'SUBSTITUTE_LOT_REASON',
    groupName: '대체 LOT 입력 사유',
    values: [
      { code: 'NO_LABEL', codeName: '라벨 미부착', order: 10 },
      { code: 'LABEL_DAMAGED', codeName: '라벨 훼손·식별 불가', order: 20 },
      { code: 'FORMAT_UNRECOGNIZED', codeName: 'LOT 번호 형식 인식 불가', order: 30 },
      { code: 'BULK_UNLABELED', codeName: '벌크 입고(개별 라벨 없음)', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    groupCode: 'VARIANCE_REASON',
    groupName: '재고실사·생산창고입고 차이 사유',
    values: [
      { code: 'MISPLACED', codeName: '오적치(위치 착오)', order: 10 },
      { code: 'DAMAGED_IN_TRANSIT', codeName: '운반 중 파손', order: 20 },
      { code: 'SPILL', codeName: '유출·누출', order: 30 },
      { code: 'COUNT_ERROR', codeName: '카운트 오류', order: 40 },
      { code: 'THEFT_LOSS', codeName: '도난·분실', order: 50 },
      { code: 'EVAPORATION_LOSS', codeName: '증발·감모', order: 60 },
    ],
  },
  {
    groupCode: 'INBOUND_RECEIPT_EXCEPTION_TYPE',
    groupName: '입하 예외 유형',
    values: [
      { code: 'CUSTOMER_SUPPLY', codeName: '고객사급', order: 10 },
      { code: 'FREE_SAMPLE', codeName: '무상샘플', order: 20 },
      { code: 'URGENT_RECEIPT', codeName: '긴급입하', order: 30 },
      { code: 'OVER_DELIVERY', codeName: '초과입하', order: 40 },
    ],
  },
  {
    groupCode: 'LOT_EXTERNAL_IDENTIFIER_TYPE',
    groupName: 'LOT 외부식별자 유형',
    values: [
      { code: 'SUPPLIER_LOT', codeName: '공급사LOT', order: 10 },
      { code: 'ERP_LOT', codeName: 'ERP LOT', order: 20 },
      { code: 'CUSTOMER_LOT', codeName: '고객LOT', order: 30 },
      { code: 'SUBCONTRACTOR_LOT', codeName: '외주처LOT', order: 40 },
    ],
  },
  {
    groupCode: 'OWNERSHIP_TYPE',
    groupName: '재고 소유 구분',
    values: [
      { code: 'OWNED', codeName: '자사소유', order: 10 },
      { code: 'CUSTOMER_SUPPLIED', codeName: '고객지급품', order: 20 },
      { code: 'CONSIGNMENT', codeName: '위탁재고', order: 30 },
    ],
  },
  {
    groupCode: 'PICKING_TYPE',
    groupName: '피킹 유형',
    values: [
      { code: 'MATERIAL', codeName: '자재출고피킹', order: 10 },
      { code: 'SHIPMENT', codeName: '제품출하피킹', order: 20 },
    ],
  },
  {
    groupCode: 'RESERVATION_TYPE',
    groupName: '재고예약 유형',
    values: [
      { code: 'MATERIAL', codeName: '자재출고예약', order: 10 },
      { code: 'SHIPMENT', codeName: '출하예약', order: 20 },
      { code: 'PRODUCTION', codeName: '생산투입예약', order: 30 },
    ],
  },
  {
    groupCode: 'INVENTORY_COUNT_TYPE',
    groupName: '재고실사 유형',
    values: [
      { code: 'PERIODIC', codeName: '정기', order: 10 },
      { code: 'ADHOC', codeName: '수시', order: 20 },
      { code: 'CYCLE', codeName: '순환', order: 30 },
    ],
  },
  {
    groupCode: 'CONTROL_OVERRIDE_REASON',
    groupName: '통제 우회 사유',
    values: [
      { code: 'EMERGENCY_WORK_ORDER', codeName: '긴급 MES W/O 우회', order: 10 },
      { code: 'OTHER', codeName: '기타(관리자 승인 예외)', order: 20 },
    ],
  },
  {
    groupCode: 'PRODUCTION_PLAN_SPLIT_REASON',
    groupName: '생산계획 분할 사유',
    values: [
      { code: 'ENGINEERING_CHANGE', codeName: '설계변경(ECN) 반영', order: 10 },
      { code: 'PART_SHORTAGE', codeName: '부품 결품 대체', order: 20 },
      { code: 'QUALITY_ISSUE', codeName: '품질 이슈로 인한 부품 교체', order: 30 },
      { code: 'SUPPLIER_CHANGE', codeName: '공급업체 변경', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    groupCode: 'WORK_ORDER_CANCEL_REASON',
    groupName: 'WO 취소 사유',
    values: [
      { code: 'CUSTOMER_ORDER_CHANGE', codeName: '고객 주문(P/O) 변경', order: 10 },
      { code: 'PLAN_CHANGE', codeName: '생산계획 변경', order: 20 },
      { code: 'MATERIAL_SHORTAGE', codeName: '자재 결품', order: 30 },
      { code: 'EQUIPMENT_FAILURE', codeName: '설비 고장', order: 40 },
      { code: 'QUALITY_ISSUE', codeName: '품질 이슈', order: 50 },
      { code: 'OTHER', codeName: '기타', order: 60 },
    ],
  },
  {
    groupCode: 'WORK_ORDER_COMPLETION_VARIANCE_REASON',
    groupName: 'WO 완료 미달·초과 사유',
    values: [
      { code: 'MATERIAL_SHORTAGE', codeName: '자재 결품', order: 10 },
      { code: 'EQUIPMENT_FAILURE', codeName: '설비 고장', order: 20 },
      { code: 'QUALITY_DEFECT', codeName: '품질 불량 다발', order: 30 },
      { code: 'PLAN_CHANGE', codeName: '생산계획 변경', order: 40 },
      { code: 'SHIFT_END', codeName: '교대 종료', nameVi: 'Kết thúc ca', order: 45 },
      { code: 'OVER_PRODUCTION', codeName: '초과 생산(계획 대비 초과 달성)', order: 50 },
      { code: 'OTHER', codeName: '기타', order: 60 },
    ],
  },
  {
    groupCode: 'WORK_SESSION_EVENT_REASON',
    groupName: '작업세션 이벤트 사유',
    values: [
      { code: 'URGENT_ORDER_INTERRUPT', codeName: '긴급 오더 끼어들기', order: 10 },
      { code: 'EQUIPMENT_FAILURE', codeName: '설비 고장', order: 20 },
      { code: 'TOOL_FAILURE', codeName: '도구 고장', order: 30 },
      { code: 'MATERIAL_SHORTAGE', codeName: '자재 결품', order: 40 },
      { code: 'MOLD_CHANGE', codeName: '금형 교체', order: 50 },
      { code: 'QUALITY_ISSUE', codeName: '품질 이슈', order: 60 },
      { code: 'OTHER', codeName: '기타', order: 70 },
    ],
  },
  {
    groupCode: 'WORK_CALENDAR_DAY_REASON',
    groupName: '근무캘린더 예외일 사유',
    values: [
      { code: 'PUBLIC_HOLIDAY', codeName: '공휴일', order: 10 },
      { code: 'COMPANY_FOUNDING_DAY', codeName: '창립기념일', order: 20 },
      { code: 'SUMMER_VACATION', codeName: '하계휴가', order: 30 },
      { code: 'PLANNED_MAINTENANCE', codeName: '설비 정기보전 휴무', order: 40 },
      { code: 'MAKEUP_WORKING_DAY', codeName: '휴일 대체 근무일', order: 50 },
      { code: 'OTHER', codeName: '기타', order: 60 },
    ],
  },
  {
    groupCode: 'LOT_HOLD_REASON',
    groupName: 'LOT 보류 사유',
    values: [
      // 창고 PDA 가 사유를 고른다(사용자 결정 2026-12-25) — 베트남어 이름과 「파손」·「오품」은 마이그 20261225100000 에도 같은 줄이 있다.
      { code: 'INCOMING_INSPECTION_WAIT', codeName: '수입검사 대기', nameVi: 'Chờ kiểm tra đầu vào', order: 10 },
      { code: 'FOREIGN_MATTER_SUSPECTED', codeName: '이물 혼입 의심', nameVi: 'Nghi lẫn dị vật', order: 20 },
      { code: 'DIMENSION_ABNORMAL', codeName: '치수 이상', nameVi: 'Kích thước bất thường', order: 30 },
      { code: 'APPEARANCE_ABNORMAL', codeName: '외관 이상', nameVi: 'Ngoại quan bất thường', order: 40 },
      { code: 'CLAIM_RECALL', codeName: '클레임·리콜', nameVi: 'Khiếu nại · Thu hồi', order: 50 },
      { code: 'DAMAGED', codeName: '파손', nameVi: 'Hư hỏng', order: 52 },
      { code: 'WRONG_ITEM', codeName: '오품', nameVi: 'Sai hàng', order: 54 },
      { code: 'OTHER', codeName: '기타', nameVi: 'Khác', order: 60 },
    ],
  },
  {
    groupCode: 'DOWNTIME_REASON',
    groupName: '설비 비가동 사유',
    values: [
      { code: 'EQUIPMENT_FAILURE', codeName: '설비 고장', order: 10 },
      { code: 'MOLD_CHANGE', codeName: '금형 교체', order: 20 },
      { code: 'MATERIAL_WAIT', codeName: '자재 대기', order: 30 },
      { code: 'LABOR_WAIT', codeName: '작업자 대기', order: 40 },
      { code: 'PREVENTIVE_MAINTENANCE', codeName: '예방보전', order: 50 },
      { code: 'OTHER', codeName: '기타', order: 60 },
    ],
  },
  {
    groupCode: 'INSPECTION_ITEM_SPEC_METHOD',
    groupName: '검사 항목 판정 방법',
    values: [
      { code: 'MEASUREMENT', codeName: '측정', order: 10 },
      { code: 'VISUAL', codeName: '외관', order: 20 },
      { code: 'FUNCTIONAL', codeName: '기능검사', order: 30 },
    ],
  },
  {
    groupCode: 'INSPECTION_SAMPLING_METHOD',
    groupName: '검사 샘플링 방식',
    values: [
      { code: 'FULL_INSPECTION', codeName: '전수검사', order: 10 },
      { code: 'SAMPLE_BY_UNIT', codeName: '샘플링(제품 단위)', order: 20 },
      { code: 'SAMPLE_BY_LOT', codeName: '샘플링(LOT 단위)', order: 30 },
      { code: 'AQL', codeName: 'AQL 샘플링', order: 40 },
    ],
  },
  {
    groupCode: 'REISSUE_REASON',
    groupName: '출력물 재발행 사유',
    values: [
      { code: 'DAMAGED', codeName: '훼손', order: 10 },
      { code: 'LOST', codeName: '분실', order: 20 },
      { code: 'PRINT_FAILURE', codeName: '인쇄 실패', order: 30 },
      { code: 'PACKAGING', codeName: '포장', order: 40 },
      { code: 'QUANTITY_CHANGE', codeName: '재구성으로 수량 변경', order: 50 },
      // 생산 LOT 분리가 원래 LOT 라벨을 다시 낼 때 서버가 붙이는 사유 — 사람이 고르는 목록에서 뺀다(피처 013 · 마이그 20261120120000).
      { code: 'LOT_SPLIT', codeName: 'LOT 분리', order: 60 },
      // POP 실적 정정 화면의 라벨 재출력 기본 사유(마이그 20261203100000).
      { code: 'RESULT_CORRECTION', codeName: '수량 정정', order: 70 },
      // 창고 POP 「수량 변경 라벨」이 조정·실사 뒤 라벨을 다시 낼 때 서버가 붙이는 사유 — 사람이 고르는 목록에서 뺀다(omf-all-around#408 · 마이그 20261204120000).
      { code: 'STOCK_ADJUSTMENT', codeName: '재고 조정·실사', order: 80 },
      { code: 'RETURN', codeName: '반납', nameVi: 'Trả lại', order: 90 },
    ],
  },
  {
    // ⚠ 잠금은 «우리 판단»이다. 설계가 명시하지 않았으나 검사 의뢰 상태는 상태 기계이고,
    // 설계가 WORK_ORDER_STATUS 를 같은 이유로 「G-31 이 아니다」로 못박았다. 과잉 잠금은
    // 불편에 그치지만 놓친 잠금은 상태 기계를 깬다 — 이견 있으면 내린다.
    groupCode: 'INSPECTION_REQUEST_STATUS',
    groupName: '검사 의뢰 상태',
    isSystemOwned: true,
    values: [
      { code: 'REQUESTED', codeName: '대기', order: 10 },
      { code: 'IN_PROGRESS', codeName: '진행', order: 20 },
      { code: 'COMPLETED', codeName: '완료', order: 30 },
      { code: 'SKIPPED', codeName: '생략', order: 40 },
      { code: 'CANCELLED', codeName: '취소', order: 50 },
    ],
  },
  {
    // 검사 결과의 수량 세 칸(accepted_qty·rejected_qty·held_qty)과 1:1이다.
    // ck_inspection_result_qty(셋의 합 = 검사 수량)가 울타리라 값을 늘리면 그 제약이 깨진다.
    groupCode: 'INSPECTION_RESULT_OVERALL_JUDGMENT',
    groupName: '검사 종합 판정',
    isSystemOwned: true,
    values: [
      { code: 'ACCEPTED', codeName: '합격', order: 10 },
      { code: 'REJECTED', codeName: '불합격', order: 20 },
      { code: 'HELD', codeName: '보류', order: 30 },
    ],
  },
  {
    // 항목 판정에는 「보류」가 없다 — 보류는 검사 «결과» 수준의 개념이고
    // 항목은 규격에 드는지 아닌지 둘뿐이다. 종합 판정과 합치지 않는다.
    groupCode: 'INSPECTION_MEASUREMENT_JUDGMENT',
    groupName: '검사 항목 판정',
    isSystemOwned: true,
    values: [
      { code: 'ACCEPTED', codeName: '합격', order: 10 },
      { code: 'REJECTED', codeName: '불합격', order: 20 },
    ],
  },
  {
    // 측정치의 값 칸 셋(numeric_value·text_value·boolean_value)과 1:1이다.
    // 넷째 값은 담을 칸이 없다 — ck_inspection_measurement 가 num_nonnulls <= 1 이다.
    groupCode: 'INSPECTION_ITEM_SPEC_DATA_TYPE',
    groupName: '검사 항목 데이터 유형',
    isSystemOwned: true,
    values: [
      { code: 'NUMERIC', codeName: '수치', order: 10 },
      { code: 'TEXT', codeName: '텍스트', order: 20 },
      { code: 'BOOLEAN', codeName: '불리언', order: 30 },
      // XRF 항목은 값 칸 셋을 쓰지 않는다 — 원소 값은 quality.inspection_xrf_value 에 따로 둔다(사용자 결정 2026-12-17).
      { code: 'XRF', codeName: 'XRF 측정', order: 40 },
    ],
  },
  {
    // XRF 재질 한도·원소 값의 원소(사용자 결정 2026-12-17). 고객이 늘릴 수 있다.
    groupCode: 'XRF_ELEMENT',
    groupName: 'XRF 원소',
    values: ['Cr', 'Cl', 'S', 'Br', 'Cd', 'Hg', 'Pb', 'Sn', 'Sb', 'As'].map((code, index) => ({
      code,
      codeName: code,
      order: (index + 1) * 10,
    })),
  },
  {
    groupCode: 'LOT_TYPE',
    groupName: 'LOT 유형',
    isSystemOwned: true,
    values: [
      { code: 'MATERIAL', codeName: '자재', order: 10 },
      { code: 'PRODUCTION', codeName: '생산', order: 20 },
      // 공정 반제품 — Routing 의 마지막이 아닌 공정 W/O 의 LOT(피처 016). 마이그 20261125180000 이 기존 DB 에 넣는다.
      { code: 'WIP', codeName: '반제품', order: 25 },
      { code: 'PRODUCT', codeName: '제품', order: 30 },
    ],
  },
  {
    groupCode: 'EQUIPMENT_INSPECTION_TYPE',
    groupName: '설비 점검 유형',
    values: [
      { code: 'DAILY', codeName: '일상', order: 10 },
      { code: 'MONTHLY', codeName: '정기', order: 20 },
      { code: 'MAINTENANCE', codeName: '보전', order: 30 },
    ],
  },
  {
    groupCode: 'EQUIPMENT_INSPECTION_JUDGMENT_METHOD',
    groupName: '설비 점검 판정 방식',
    isSystemOwned: true,
    values: [
      { code: 'VISUAL', codeName: '육안', order: 10 },
      { code: 'MEASUREMENT', codeName: '측정값', order: 20 },
    ],
  },
  {
    groupCode: 'QUALITY_INSPECTION_TYPE',
    groupName: '품질 검사 유형',
    isSystemOwned: true,
    values: [
      { code: 'IQC', codeName: '수입검사', order: 10 },
      { code: 'PQC', codeName: '공정검사', order: 20 },
      { code: 'OQC', codeName: '출하검사', order: 30 },
    ],
  },
  {
    groupCode: 'CYCLE_TYPE',
    groupName: '주기 단위',
    isSystemOwned: true,
    values: [
      { code: 'DAY', codeName: '일', order: 10 },
      { code: 'WEEK', codeName: '주', order: 20 },
      { code: 'MONTH', codeName: '월', order: 30 },
      { code: 'YEAR', codeName: '년', order: 40 },
    ],
  },
  {
    groupCode: 'INSTRUMENT_TYPE',
    groupName: '계측기 유형',
    values: [
      { code: 'CALIPER', codeName: '캘리퍼스', order: 10 },
      { code: 'MICROMETER', codeName: '마이크로미터', order: 20 },
      { code: 'GAUGE', codeName: '게이지', order: 30 },
    ],
  },

  // ── 코드 사전(6d03a44) 등록부 그룹 ────────────────────────────────────────
  // 계약이 codeGroupCode= 로 가리키는데 시드가 없던 그룹 37개. 값·소유는 code-dictionary.md 의
  // CD-* 행을 그대로 옮겼다. registry-system(isSystemOwned) 은 서버 판정·화면 분기가 값에
  // 걸린 그룹이고, 값이 빈 등록부 9개는 고객이 W-06-06 에서 채운다 — 그룹 행이 없으면
  // GET /mdm/code-values 가 「그룹 없음」과 「값 없음」을 가르지 못한다.
  // ⚠ 값에 서버 동작이 걸린 그룹의 기존 코드 리터럴은 별도 PR 이 맞춘다(INTEGRATION_MESSAGE_STATUS → PR E).
  {
    groupCode: 'APPROVAL_REQUEST_STATUS',
    groupName: '결재 요청 상태',
    isSystemOwned: true,
    values: [
      { code: 'PENDING', codeName: '대기', order: 10 },
      { code: 'APPROVED', codeName: '승인', order: 20 },
      { code: 'REJECTED', codeName: '반려', order: 30 },
      { code: 'WITHDRAWN', codeName: '회수', order: 40 },
    ],
  },
  {
    // GRANT·REVOKE 는 「누가 언제 권한을 줬나」가 남는 자리(W-CO-02 §8-8).
    groupCode: 'AUDIT_EVENT_TYPE',
    groupName: '감사 이벤트 유형',
    isSystemOwned: true,
    values: [
      { code: 'CREATE', codeName: '생성', order: 10 },
      { code: 'UPDATE', codeName: '수정', order: 20 },
      { code: 'DELETE', codeName: '삭제', order: 30 },
      { code: 'GRANT', codeName: '권한 부여', order: 40 },
      { code: 'REVOKE', codeName: '권한 회수', order: 50 },
    ],
  },
  {
    // 비가동 집계에 드는가가 이 값으로 갈린다(M-05-02).
    groupCode: 'BREAKDOWN_OCCURRENCE_STATE',
    groupName: '고장 시점 설비 상태',
    isSystemOwned: true,
    values: [
      { code: 'STOPPED', codeName: '정지', order: 10 },
      { code: 'ABNORMAL', codeName: '이상 가동', order: 20 },
    ],
  },
  {
    // 외부 기관이면 agencyName 필수·performedByUserId 비움(공유계약 A-2 짝 제약).
    groupCode: 'CALIBRATION_AGENCY_TYPE',
    groupName: '교정 기관 구분',
    isSystemOwned: true,
    values: [
      { code: 'INTERNAL', codeName: '내부', order: 10 },
      { code: 'EXTERNAL', codeName: '외부', order: 20 },
    ],
  },
  {
    // 등록부지만 CALIBRATION 하나는 서버가 이름으로 지목한다(사용 가부 판정 · 2026-09-02).
    groupCode: 'CALIBRATION_HISTORY_TYPE',
    groupName: '계측기 이력 유형',
    values: [
      { code: 'CALIBRATION', codeName: '교정', order: 10 },
      { code: 'CHECK', codeName: '점검', order: 20 },
    ],
  },
  {
    groupCode: 'DEFECT_RECORD_SOURCE',
    groupName: '불량 기록 원천',
    isSystemOwned: true,
    values: [
      { code: 'FIELD', codeName: '현장', order: 10 },
      { code: 'PQC', codeName: '공정검사', order: 20 },
      { code: 'OQC', codeName: '출하검사', order: 30 },
      { code: 'REPAIR', codeName: '수리', order: 40 },
      { code: 'CLAIM', codeName: '클레임', order: 50 },
      // 수입검사 불합격 사유(omf-all-around#106) — 마이그 20261016100000 에도 같은 줄이 있다.
      { code: 'IQC', codeName: '수입검사', order: 60 },
      // 투입 뒤 발견한 자재 불량(omf-all-around#108) — 마이그 20261020100000 에도 같은 줄이 있다.
      { code: 'MATERIAL', codeName: '자재 불량', order: 70 },
    ],
  },
  {
    // 어디서 «발견»했나(DEFECT_RECORD_SOURCE)와 다른 축 — 누구 탓인가(W-03-05 §5-2).
    groupCode: 'DEFECT_RESPONSIBILITY_TYPE',
    groupName: '불량 귀책 구분',
    values: [],
  },
  {
    groupCode: 'EQUIPMENT_BREAKDOWN_STATUS',
    groupName: '고장 접수 상태',
    isSystemOwned: true,
    values: [
      { code: 'RECEIVED', codeName: '접수', order: 10 },
      { code: 'HANDLING', codeName: '처리중', order: 20 },
      { code: 'DONE', codeName: '완료', order: 30 },
    ],
  },
  {
    groupCode: 'INSPECTION_RESULT_STATUS',
    groupName: '검사 성적서 상태',
    isSystemOwned: true,
    values: [
      { code: 'DRAFT', codeName: '작성중', order: 10 },
      { code: 'CONFIRMED', codeName: '확정', order: 20 },
      // 생산 창고 OQC 판정 취소(사용자 결정 2026-12-25) — 마이그 20261225040000 에도 같은 줄이 있다.
      { code: 'CANCELLED', codeName: '취소', order: 30 },
    ],
  },
  {
    groupCode: 'INTEGRATION_MESSAGE_STATUS',
    groupName: 'ERP 연계 메시지 상태',
    isSystemOwned: true,
    values: [
      { code: 'PENDING', codeName: '대기', order: 10 },
      { code: 'PROCESSING', codeName: '처리중', order: 20 },
      { code: 'DONE', codeName: '완료', order: 30 },
      { code: 'FAILED', codeName: '실패', order: 40 },
      // 송신 전 취소된 출하 메시지(omf-all-around#305) — 러너는 PENDING 만 집는다.
      { code: 'CANCELLED', codeName: '취소', order: 50 },
    ],
  },
  {
    // 계약이 일부러 열어 둔 자리 — 이 밖의 값도 막지 않고 withinConfirmedScope 가 확정 목록 안인지 말한다.
    groupCode: 'INTERFACE_TARGET',
    groupName: '연계 대상',
    values: [
      { code: 'ITEM', codeName: '품목', order: 10 },
      { code: 'BOM', codeName: 'BOM', order: 20 },
      { code: 'ORGANIZATION', codeName: '조직', order: 30 },
      { code: 'WORKER', codeName: '작업자', order: 40 },
      { code: 'PURCHASE_ORDER', codeName: '발주', order: 50 },
    ],
  },
  {
    // 전표 상태와 다른 축 — 전기·취소가 없다(W-01-04 §3).
    groupCode: 'INVENTORY_COUNT_STATUS',
    groupName: '재고 실사 상태',
    isSystemOwned: true,
    values: [
      { code: 'PLANNED', codeName: '계획', order: 10 },
      { code: 'IN_PROGRESS', codeName: '진행중', order: 20 },
      { code: 'COMPLETED', codeName: '완료', order: 30 },
    ],
  },
  {
    groupCode: 'LATE_ENTRY_REASON',
    groupName: '지연 입력 사유',
    values: [],
  },
  {
    // 물류 전표 9종(LOGISTICS_DOCUMENT_TYPE 과 같은 집합) 공용 상태(W-01-13 §3).
    groupCode: 'LOGISTICS_DOCUMENT_STATUS',
    groupName: '물류 전표 상태',
    isSystemOwned: true,
    values: [
      // 계획 기반 출고 요청의 배포 전 상태(피처 003) — 마이그 20261103120000 도 넣는다.
      { code: 'WAITING', codeName: '대기', order: 5 },
      { code: 'REGISTERED', codeName: '등록', order: 10 },
      { code: 'POSTED', codeName: '전기완료', order: 20 },
      { code: 'CANCEL_REQUESTED', codeName: '취소요청', order: 30 },
      { code: 'CANCELLED', codeName: '취소완료', order: 40 },
    ],
  },
  {
    groupCode: 'LOT_SOURCE_TYPE',
    groupName: 'LOT 발생 원천',
    isSystemOwned: true,
    values: [
      { code: 'INBOUND_RECEIPT_LINE', codeName: '입하 라인', order: 10 },
      { code: 'RECYCLE_ENTRY', codeName: '재생재 등록', order: 20 },
      { code: 'WORK_ORDER', codeName: 'MES W/O(선발행)', order: 30 },
      // 처분 선별의 불량분 LOT — 원 LOT 이 원천이다(omf-all-around#108 · 마이그 20261020110000).
      { code: 'LOT_SPLIT', codeName: 'LOT 분할(선별 불량분)', order: 40 },
      // 미리 만든 자재 관리 LOT — 받기 때 INBOUND_RECEIPT_LINE 으로 바뀐다(피처 005 · 마이그 20261112090000).
      { code: 'MATERIAL_LOT_BATCH', codeName: '자재 관리 LOT 발행 묶음', order: 50 },
      // 부분 출고가 떼어 낸 분할 LOT — source_id 는 출고 라인이다(피처 008 · 마이그레이션 없음).
      { code: 'GOODS_ISSUE_SPLIT', codeName: '분할 출고', order: 60 },
      // POP 생산 LOT 분리가 떼어 낸 자식 LOT — source_id 는 분리 기록(trace.product_lot_split)이다(피처 013).
      { code: 'PRODUCT_LOT_SPLIT', codeName: '생산 LOT 분리', order: 70 },
      // 재고 직접 등록이 만든 LOT — source_id 는 등록 기록(inventory.stock_direct_registration)이다(omf-all-around#376 · 마이그 20261202160000).
      { code: 'STOCK_DIRECT_REGISTRATION', codeName: '재고 직접 등록', order: 80 },
      // 재작업에서 못 고친 수량을 떼어 낸 불량 LOT — source_id 는 생산 실적이다(마이그 20261217130000).
      { code: 'REWORK_SPLIT', codeName: '재작업 불량 분리', order: 90 },
      // 피킹 확인 때 떼어 낸 소포장 LOT — source_id 는 그 소포장을 집은 피킹 라인이다(사용자 결정 2026-12-21 · 마이그 20261221160000).
      { code: 'PICKING_SPLIT', codeName: '피킹 소포장', order: 100 },
      // 생산 창고 OQC 합격 판정이 뺀 불량 LOT — source_id 는 판정(inspection_result)이다(사용자 결정 2026-12-25 · 마이그 20261225130000).
      { code: 'OQC_REMOVAL_SPLIT', codeName: 'OQC 불량 분리', order: 110 },
    ],
  },
  {
    // 지시 전체(MAINTENANCE_ORDER_STATUS)와 다른 축 — 항목 하나의 상태.
    groupCode: 'MAINTENANCE_ORDER_ITEM_STATUS',
    groupName: '보전 지시 항목 상태',
    isSystemOwned: true,
    values: [
      { code: 'PLANNED', codeName: '계획', order: 10 },
      { code: 'DONE', codeName: '완료', order: 20 },
      { code: 'NA', codeName: '해당 없음', order: 30 },
    ],
  },
  {
    groupCode: 'MAINTENANCE_ORDER_STATUS',
    groupName: '보전 지시 상태',
    isSystemOwned: true,
    values: [
      { code: 'ISSUED', codeName: '발행', order: 10 },
      { code: 'DONE', codeName: '완료', order: 20 },
      { code: 'CANCELLED', codeName: '취소', order: 30 },
    ],
  },
  {
    // 연계 정의의 TRIGGER_TYPE(EVENT·TIME_SCHEDULE)과 이름만 같고 축이 다르다.
    // 이 조합이 maintenanceTypeCode 를 정한다 — 고장이 섞이면 사후 보전(W-05-05 §5-3).
    groupCode: 'MAINTENANCE_ORDER_TRIGGER_TYPE',
    groupName: '보전 지시 촉발 유형',
    isSystemOwned: true,
    values: [
      { code: 'BREAKDOWN', codeName: '고장', order: 10 },
      { code: 'INSPECTION_NG', codeName: '점검 불합격', order: 20 },
      { code: 'PM_DUE', codeName: '주기 도래', order: 30 },
    ],
  },
  {
    // 값 집합이 대상(설비 보전·툴 예방보전)에 따라 다르다 — 고객이 채운다.
    groupCode: 'MAINTENANCE_RESULT_LINE_RESULT',
    groupName: '보전 실적 항목 결과',
    values: [],
  },
  {
    groupCode: 'MATERIAL_CHANGE_REASON',
    groupName: '러닝체인지 교체 사유',
    values: [],
  },
  {
    // (item_code, mes_category_code) 복합 유일 인덱스가 이 값에 걸린다(M-01-12 §5-B).
    groupCode: 'MES_CATEGORY',
    groupName: 'MES 구분',
    isSystemOwned: true,
    values: [
      { code: 'NEW', codeName: '신재', order: 10 },
      { code: 'RECYCLED', codeName: '재생재', order: 20 },
    ],
  },
  {
    // 툴마다 사용자가 고르는 «설정» — 값이 늘면 PM 도래 판정 규칙이 함께 늘어야 한다.
    groupCode: 'MOLD_PM_TRIGGER_TYPE',
    groupName: '툴 예방보전 판정 기준',
    isSystemOwned: true,
    values: [
      { code: 'SHOT', codeName: '샷수', order: 10 },
      { code: 'DATE', codeName: '날짜', order: 20 },
      { code: 'BOTH', codeName: '겸용', order: 30 },
      { code: 'NONE', codeName: '없음', order: 40 },
    ],
  },
  {
    groupCode: 'NONCONFORMANCE_SEVERITY',
    groupName: '부적합 심각도',
    values: [
      { code: 'CRITICAL', codeName: '중대', order: 10 },
      { code: 'MAJOR', codeName: '중', order: 20 },
      { code: 'MINOR', codeName: '경', order: 30 },
    ],
  },
  {
    // 이 값이 처분 판정 화면의 진입 목록을 가른다(W-04-07 §3).
    groupCode: 'NONCONFORMANCE_STATUS',
    groupName: '부적합 상태',
    isSystemOwned: true,
    values: [
      { code: 'NOT_REQUESTED', codeName: '의뢰 전', order: 10 },
      { code: 'PENDING_DECISION', codeName: '판정 대기', order: 20 },
      { code: 'DECIDED', codeName: '판정 완료', order: 30 },
      // IQC 판정 확정 취소(피처 005 · 마이그 20261112090000).
      { code: 'CANCELLED', codeName: '취소', order: 40 },
    ],
  },
  // ── 입하 LOT(피처 005 · omf-all-around#254) — 마이그 20261112090000 에도 같은 그룹·값이 있다. ──
  {
    groupCode: 'INBOUND_LOT_STATUS',
    groupName: '입하 LOT 상태',
    isSystemOwned: true,
    values: [
      { code: 'RECEIVING', codeName: '입하 중', order: 10 },
      { code: 'RECEIVED', codeName: '입하 완료', order: 20 },
      { code: 'FINALIZED', codeName: '최종 마감', order: 30 },
      { code: 'VOIDED', codeName: '폐기', order: 40 },
    ],
  },
  {
    groupCode: 'INBOUND_LOT_EVENT_TYPE',
    groupName: '입하 LOT 이력 유형',
    isSystemOwned: true,
    values: [
      { code: 'CREATED_BY_RECEIVE', codeName: '받기로 생성', order: 10 },
      { code: 'LOTS_REGISTERED', codeName: '자재 관리 LOT 등록', order: 20 },
      { code: 'LOTS_UNREGISTERED', codeName: '자재 관리 LOT 해제', order: 30 },
      { code: 'SUPPLIER_LOT_SET', codeName: '공급사 LOT 번호 변경', order: 40 },
      { code: 'RECEIPT_CLOSED', codeName: '입하 마감', order: 50 },
      { code: 'RECEIPT_REOPENED', codeName: '마감 취소', order: 60 },
      { code: 'ALLOCATION_EDITED', codeName: '배정 수정', order: 70 },
      { code: 'RECEIPT_FINALIZED', codeName: '최종 마감', order: 80 },
      { code: 'SPLIT', codeName: '분리', order: 90 },
      { code: 'VOIDED', codeName: '폐기', order: 100 },
      { code: 'RETURN_RELEASED', codeName: '반품으로 P/O 배정 줄임', order: 110 },
      { code: 'RETURN_RESTORED', codeName: '반품 취소로 P/O 배정 되돌림', order: 120 },
      { code: 'REPLACEMENT_EDITED', codeName: '교환품 표시 수정', order: 130 },
      { code: 'UNALLOCATED_CONFIRMED', codeName: 'P/O 없는 수량 확인', order: 140 },
    ],
  },
  {
    // 반품 처분 뒤 공급사가 무엇을 하는가 — 교환 · 공급처 재작업은 다시 들어올 물건을 기다린다(사용자 결정 2026-12-25).
    groupCode: 'RETURN_PLAN',
    groupName: '반품 구분',
    isSystemOwned: true,
    values: [
      { code: 'RETURN_ONLY', codeName: '반품만', order: 10 },
      { code: 'EXCHANGE', codeName: '교환', order: 20 },
      { code: 'SUPPLIER_REWORK', codeName: '공급처 재작업', order: 30 },
    ],
  },
  {
    groupCode: 'INBOUND_LOT_ERP_SEND_MODE',
    groupName: '입하 LOT ERP 전송 방식',
    isSystemOwned: true,
    values: [
      { code: 'PER_RECEIPT', codeName: '입고별 전송', order: 10 },
      { code: 'ON_FINALIZE', codeName: '최종 마감 때 전송', order: 20 },
    ],
  },
  {
    groupCode: 'INSPECTION_REQUEST_EVENT_TYPE',
    groupName: 'IQC 변경 이력 유형',
    isSystemOwned: true,
    values: [
      { code: 'RESULT_ADDED', codeName: '결과 추가', order: 10 },
      { code: 'RESULT_UPDATED', codeName: '결과 수정', order: 20 },
      { code: 'RESULT_DELETED', codeName: '결과 삭제', order: 30 },
      { code: 'CONFIRMED', codeName: '판정 확정', order: 40 },
      { code: 'CONFIRM_CANCELLED', codeName: '확정 취소', order: 50 },
      { code: 'REOPENED_BY_REWORK', codeName: '재작업 재열기', order: 60 },
      { code: 'SPLIT_OUT', codeName: '분리로 나감', order: 90 },
      { code: 'SPLIT_IN', codeName: '분리로 들어옴', order: 100 },
      { code: 'CANCELLED_BY_REOPEN', codeName: '마감 취소로 무효', order: 110 },
      // 검사 수동 등록(사용자 결정 2026-12-15) — 마이그 20261215090000 에도 같은 줄이 있다.
      { code: 'MANUAL_CREATED', codeName: '수동 등록', order: 120 },
      { code: 'MANUAL_UPDATED', codeName: '수동 수정', order: 130 },
      { code: 'MANUAL_CANCELLED', codeName: '수동 취소', order: 140 },
      { code: 'PLAN_VERSION_UPDATED', codeName: '검사 기준 최신판 적용', order: 150 },
    ],
  },
  {
    // UPDATED 는 W-02-06 의 ERP W/O 변경 이벤트를 담는 값 — ERP 매핑 없음(2026-09-02).
    groupCode: 'PRODUCTION_ORDER_STATUS',
    groupName: 'ERP W/O 상태',
    isSystemOwned: true,
    values: [
      { code: 'RECEIVED', codeName: '수신', order: 10 },
      { code: 'UPDATED', codeName: '수정됨', order: 20 },
      { code: 'CANCELLED', codeName: '취소', order: 30 },
    ],
  },
  {
    // MASTER_VERSION_STATUS 와 같은 축이되 「폐기」가 이 리소스에 없어 둘이다.
    groupCode: 'PRODUCTION_PLAN_STATUS',
    groupName: '생산계획 상태',
    isSystemOwned: true,
    values: [
      { code: 'DRAFT', codeName: '작성중', order: 10 },
      { code: 'CONFIRMED', codeName: '확정', order: 20 },
    ],
  },
  {
    // 서버가 대조하고 OTHER 에만 자유 입력을 강제한다(마이그 20261203100000).
    groupCode: 'PRODUCTION_RESULT_CORRECT_REASON',
    groupName: '실적 정정 사유',
    isSystemOwned: true,
    values: [
      { code: 'MISENTRY', codeName: '오기입', order: 10 },
      { code: 'ACTUAL_QTY_DIFF', codeName: '실수량 차이', order: 20 },
      { code: 'REJUDGE', codeName: '양품·불량 재판정', order: 30 },
      { code: 'DUPLICATE_ENTRY', codeName: '중복 입력', order: 40 },
      { code: 'OTHER', codeName: '기타', order: 50 },
    ],
  },
  {
    // POP 퍼지 사유 — 서버가 대조한다(마이그 20261211090000).
    groupCode: 'PURGE_REASON',
    groupName: '퍼지 사유',
    isSystemOwned: true,
    values: [
      { code: 'ITEM_CHANGE', codeName: '품목 전환', order: 10 },
      { code: 'COLOR_CHANGE', codeName: '색 교체', order: 20 },
      { code: 'STARTUP', codeName: '가동 시작', order: 30 },
      { code: 'AFTER_STOP', codeName: '설비 정지 뒤', order: 40 },
      { code: 'ETC', codeName: '기타', order: 50 },
    ],
  },
  {
    // 임시 적치는 사유(PUTAWAY_TASK_TEMPORARY_REASON)가 함께 필수다.
    groupCode: 'PUTAWAY_TASK_STATUS',
    groupName: '적치 작업 상태',
    isSystemOwned: true,
    values: [
      { code: 'PENDING', codeName: '적치 대기', order: 10 },
      { code: 'COMPLETED', codeName: '적치 완료', order: 20 },
      { code: 'COMPLETED_TEMPORARY', codeName: '임시 적치 완료', order: 30 },
      { code: 'CANCELLED', codeName: '전량 반품으로 적치 취소', order: 40 },
    ],
  },
  {
    // logistics.goods_receipt_line.putaway_mode_code — PDA 지시 없는 적치(omf-all-around#294). 그 밖의 입고는 NULL.
    // 마이그 `20261118090000_putaway_direct` 에도 같은 값(베트남어 이름 포함)이 있다.
    groupCode: 'GOODS_RECEIPT_PUTAWAY_MODE',
    groupName: '입고 적치 방식',
    isSystemOwned: true,
    values: [
      { code: 'DESIGNATED', codeName: '지정 위치', order: 10 },
      { code: 'UNDESIGNATED', codeName: '미지정 위치 적치', order: 20 },
      { code: 'TEMPORARY', codeName: '임시 적치', order: 30 },
    ],
  },
  {
    // 번복은 「수정」이 아니라 «재검사 회차» — 이 사유가 그 회차의 근거다. 입하 LOT IQC 는 불합격·보류를 덮는 결과에 필수(피처 005
    // FR-023a). 기본값 둘은 마이그 `20261113090000_reinspection_reason_defaults` 에도 같은 줄이 있다 — 열린 그룹이라 고객사가 더한다.
    groupCode: 'REINSPECTION_REASON',
    groupName: '재검사 사유',
    values: [
      { code: 'REMEASURE', codeName: '재측정', order: 10 },
      { code: 'REWORK_REINSPECT', codeName: '재작업 후 재검', order: 20 },
    ],
  },
  {
    // OA 제품 검사표를 쓰는 공장 코드(omf-all-around#89 · 장부 P-102 · 담당자 결정 2026-10-21) — 사업부가 부품·OA 를 함께
    // 가져 공장으로 가른다. 마이그 `20261021190000_inspection_sheet_plant` 에도 같은 줄이 있다.
    groupCode: 'INSPECTION_SHEET_PLANT',
    groupName: '제품 검사표 사용 공장(OA)',
    isSystemOwned: true,
    values: [{ code: 'PL13', codeName: 'OA Plant', order: 10 }],
  },
  {
    // OA 제품 검사표의 단계(omf-all-around#89 · 장부 P-102) — 출력 배치가 이 코드로 칸을 고른다. 마이그
    // `20261021170000_inspection_sheet` 에도 같은 줄이 있다(배포는 시드를 안 돌린다).
    groupCode: 'INSPECTION_SHEET_STEP',
    groupName: '제품 검사표 단계',
    isSystemOwned: true,
    values: [
      { code: 'PROCESS_1', codeName: '공정검사1', order: 10 },
      { code: 'PROCESS_2', codeName: '공정검사2', order: 20 },
      { code: 'PROCESS_3', codeName: '공정검사3', order: 30 },
      { code: 'PROCESS_4', codeName: '공정검사4', order: 40 },
      { code: 'PROCESS_5', codeName: '공정검사5', order: 50 },
      { code: 'SHIPMENT', codeName: '출하검사', order: 60 },
      { code: 'CROSS_CHECK', codeName: '검사 교차 확인', order: 70 },
      { code: 'SAMPLING', codeName: '발취(샘플) 검사', order: 80 },
    ],
  },
  {
    // 4M 변경품의 변경 종류(omf-all-around#63 · 장부 P-86) — 고객 회신 전 기본 4종. 마이그
    // `20261021150000_lot_four_m_change` 에도 같은 줄이 있다(배포는 시드를 안 돌린다).
    groupCode: 'FOUR_M_CHANGE_TYPE',
    groupName: '4M 변경 종류',
    values: [
      { code: 'MAN', codeName: '사람', order: 10 },
      { code: 'MACHINE', codeName: '설비', order: 20 },
      { code: 'MATERIAL', codeName: '자재', order: 30 },
      { code: 'METHOD', codeName: '방법', order: 40 },
    ],
  },
  {
    // ERP 수신이 이 둘 사이만 옮긴다 — MES 에는 수주 상태를 바꾸는 길이 없다(장부 P-72).
    groupCode: 'SALES_ORDER_STATUS',
    groupName: '수주 상태',
    isSystemOwned: true,
    values: [
      { code: 'RECEIVED', codeName: '수신', order: 10 },
      { code: 'CANCELLED', codeName: '취소', order: 20 },
    ],
  },
  {
    // 확정이 PGI 송신을 부르고 취소가 되돌린다(W-04-04 §5-1 · W-04-12 §5-2).
    groupCode: 'SHIPMENT_STATUS',
    groupName: '출하 상태',
    isSystemOwned: true,
    values: [
      { code: 'UNCONFIRMED', codeName: '미확정', order: 10 },
      { code: 'CONFIRMED', codeName: '확정', order: 20 },
      { code: 'CANCELLED', codeName: '취소', order: 30 },
    ],
  },
  {
    // logistics.shipment_request_lot.status_code — PDA LOT 통째 피킹(omf-all-around#305). 마이그 `20261118120000_shipment_request_lot` 에도
    // 같은 값(베트남어 이름 포함)이 있다.
    groupCode: 'SHIPMENT_REQUEST_LOT_STATUS',
    groupName: '출하 지시 피킹 LOT 상태',
    isSystemOwned: true,
    values: [
      { code: 'PICKED', codeName: '피킹', order: 10 },
      { code: 'REPLACED', codeName: '교체됨', order: 20 },
      { code: 'SHIPPED', codeName: '출하됨', order: 30 },
      { code: 'UNPICKED', codeName: '피킹 뺌', order: 40 },
    ],
  },
  {
    // production.wip_lot_adjustment.reason_code — 반제품 조정 사유(피처 018 · omf-all-around#365). 마이그 `20261202100000_wip_quantity_stock` 에도
    // 같은 값(베트남어 이름 포함)이 있다. 고객이 값을 늘릴 수 있다.
    groupCode: 'WIP_ADJUST_REASON',
    groupName: '반제품 조정 사유',
    values: [
      { code: 'SCRAP', codeName: '폐기', order: 10 },
      { code: 'COUNT_DIFF', codeName: '실사 차이', order: 20 },
      { code: 'OTHER', codeName: '기타', order: 30 },
    ],
  },
  {
    // inventory.stock_direct_registration.reason_code — 재고 직접 등록 사유(omf-all-around#376). 마이그 `20261202160000_stock_direct_registration` 에도
    // 같은 값(베트남어 이름 포함)이 있다. 고객이 값을 늘릴 수 있다.
    groupCode: 'STOCK_DIRECT_REGISTRATION_REASON',
    groupName: '재고 직접 등록 사유',
    values: [
      { code: 'OPENING_STOCK', codeName: '기초재고 이관', order: 10 },
      { code: 'MISSING_ENTRY', codeName: '전산 누락 보정', order: 20 },
      { code: 'OTHER', codeName: '기타', order: 30 },
    ],
  },
  {
    groupCode: 'STOCK_REINSTATEMENT_REASON',
    groupName: '재고 재등록 사유',
    values: [],
  },
  {
    groupCode: 'STOCK_TRANSFER_REASON',
    groupName: '재고 이동 사유',
    values: [],
  },
  {
    // 불량 반출일 때만 사유 칸을 연다(M-01-10 §4) — 값이 늘면 화면 분기가 따라가지 못한다.
    groupCode: 'STOCK_TRANSFER_TYPE',
    groupName: '재고 이동 유형',
    isSystemOwned: true,
    values: [
      { code: 'NORMAL', codeName: '일반', order: 10 },
      { code: 'DEFECT_RETURN', codeName: '불량 반출', order: 20 },
      { code: 'LOCATION_MOVE', codeName: '위치 이동', order: 30 },
      // 도착 검사에서 불합격한 자재를 보낸 공장으로 돌려보낸다 — 마이그 20261225070000 에도 같은 줄이 있다.
      { code: 'INTERPLANT_RETURN', codeName: '공장간 반송', order: 40 },
    ],
  },
  {
    // REQ-PR-0003 「모든 도구」를 담는 축 — 테이블 이름(mdm.mold)은 바꾸지 않는다(W-05-13 §3-3).
    groupCode: 'TOOL_TYPE',
    groupName: '도구 유형',
    values: [
      { code: 'MOLD', codeName: '금형', order: 10 },
      { code: 'JIG', codeName: '지그', order: 20 },
      { code: 'OTHER', codeName: '그 밖의 도구', order: 30 },
    ],
  },
  {
    groupCode: 'WORK_ORDER_HOLD_REASON',
    groupName: 'MES W/O 보류 사유',
    values: [],
  },
  {
    groupCode: 'WORK_ORDER_TYPE',
    groupName: 'MES W/O 유형',
    isSystemOwned: true,
    values: [
      { code: 'NORMAL', codeName: '일반', order: 10 },
      { code: 'EMERGENCY', codeName: '긴급', order: 20 },
      { code: 'REWORK', codeName: '재작업', order: 30 },
    ],
  },
  {
    // 세션에서 «맡은 역할» — 사람의 직위·권한 축이 아니다(app.role · L-2-1).
    groupCode: 'WORK_SESSION_WORKER_ROLE',
    groupName: '작업 세션 작업자 역할',
    values: [
      { code: 'MAIN', codeName: '주작업자', order: 10 },
      { code: 'SUB', codeName: '부작업자', order: 20 },
    ],
  },
];

/**
 * 기본 채번규칙 — 공장을 가리지 않는 전역 규칙(plant_id=null)이다.
 *
 * 공장별로 다른 번호 체계가 필요해지면 관리 화면에서 공장 지정 규칙을 더한다.
 * 발번기가 「지정된 축이 많을수록 이긴다」로 고르므로 전역 규칙은 그대로 둬도 된다.
 */
/**
 * 다형 참조 대상 등록부 — app.entity_type_registry.
 *
 * 물리에 다형 참조 쌍이 27개 있다(`*_type_code` + `*_id`). 유형 코드가 어느 표의 어느
 * 컬럼을 가리키는지 적어 두는 곳이 이 표인데 비어 있었다.
 *
 * 비어 있으면 두 가지가 막힌다 — app.localized_text·integration.record_provenance 가
 * entity_type_code 로 이 표를 FK 참조하므로 «어떤 행도 INSERT 할 수 없다». 그리고
 * 유형 목록이 없으면 target_id 만으로 걸러 다른 유형의 같은 번호가 섞인다.
 *
 * 값은 이미 확정된 것만 담는다 — 채번 문서유형 10종(DOCUMENT_TYPE 시드)과 설계가
 * 첨부 대상으로 확정한 4종, 그리고 예비품 출고의 원천인 보전지시다. 완결 목록이
 * 아니며 쓰이는 유형이 늘면 함께 는다.
 */
const ENTITY_TYPES = [
  { code: 'LOT', schema: 'trace', table: 'lot', idColumn: 'lot_id' },
  { code: 'WORK_ORDER', schema: 'production', table: 'work_order', idColumn: 'work_order_id' },
  {
    code: 'PRODUCTION_RESULT',
    schema: 'production',
    table: 'production_result',
    idColumn: 'production_result_id',
  },
  {
    code: 'INSPECTION_REQUEST',
    schema: 'quality',
    table: 'inspection_request',
    idColumn: 'inspection_request_id',
  },
  {
    code: 'INSPECTION_RESULT',
    schema: 'quality',
    table: 'inspection_result',
    idColumn: 'inspection_result_id',
  },
  {
    code: 'GOODS_RECEIPT',
    schema: 'logistics',
    table: 'goods_receipt',
    idColumn: 'goods_receipt_id',
  },
  { code: 'GOODS_ISSUE', schema: 'logistics', table: 'goods_issue', idColumn: 'goods_issue_id' },
  { code: 'SHIPMENT', schema: 'logistics', table: 'shipment', idColumn: 'shipment_id' },
  {
    code: 'STOCK_TRANSFER',
    schema: 'logistics',
    table: 'stock_transfer',
    idColumn: 'stock_transfer_id',
  },
  {
    code: 'NONCONFORMANCE',
    schema: 'quality',
    table: 'nonconformance',
    idColumn: 'nonconformance_id',
  },
  { code: 'NOTICE', schema: 'app', table: 'notice', idColumn: 'notice_id' },
  { code: 'WAREHOUSE', schema: 'mdm', table: 'warehouse', idColumn: 'warehouse_id' },
  { code: 'BREAKDOWN', schema: 'maintenance', table: 'breakdown', idColumn: 'breakdown_id' },
  {
    code: 'INBOUND_RECEIPT',
    schema: 'logistics',
    table: 'inbound_receipt',
    idColumn: 'inbound_receipt_id',
  },
  // ⚠ INBOUND_RECEIPT(입하 «건»)와 다른 축이다. 첨부는 건에 붙고 LOT 원천은 라인을
  //    가리킨다 — 계약이 「발번 단위는 건이 아니라 라인」으로 확정했고
  //    InboundReceiptLine.lotId 가 그 짝이다(P-01-01 §3-6 · omf-mes#326).
  //    둘을 갈지 않고 함께 둔다.
  {
    code: 'INBOUND_RECEIPT_LINE',
    schema: 'logistics',
    table: 'inbound_receipt_line',
    idColumn: 'inbound_receipt_line_id',
  },
  // trace.lot.source_type_code 의 나머지 확정값. sourceId 는 등록 건 자체를 가리킨다.
  { code: 'RECYCLE_ENTRY', schema: 'logistics', table: 'recycle_entry', idColumn: 'recycle_entry_id' },
  {
    code: 'STOCK_DIRECT_REGISTRATION',
    schema: 'inventory',
    table: 'stock_direct_registration',
    idColumn: 'stock_direct_registration_id',
  },
  // 엑셀 묶음(omf-all-around#495) — 결재 요청의 대상이다.
  {
    code: 'STOCK_DIRECT_REGISTRATION_BATCH',
    schema: 'inventory',
    table: 'stock_direct_registration_batch',
    idColumn: 'stock_direct_registration_batch_id',
  },
  {
    code: 'MAINTENANCE_ORDER',
    schema: 'maintenance',
    table: 'maintenance_order',
    idColumn: 'maintenance_order_id',
  },
  // 결재 대상(CD-APPROVAL-TARGET-TYPE) 8값 중 등록부에 없던 둘 — 실재하는 표를 적는다.
  // `INBOUND_LOT` 은 대응(trace.lot·lot_id)이 계약에 있지만 `uq_entity_type_table` 에 `LOT` 이
  // 이미 그 표를 차지해 넣을 수 없다 — 등록부를 실제로 읽는 자리가 생길 때 `INBOUND_LOT → LOT`
  // 별칭으로 푼다(I-1.md R-7).
  {
    code: 'INVENTORY_ADJUSTMENT',
    schema: 'inventory',
    table: 'inventory_adjustment',
    idColumn: 'inventory_adjustment_id',
  },
  {
    code: 'PURCHASE_ORDER',
    schema: 'logistics',
    table: 'purchase_order',
    idColumn: 'purchase_order_id',
  },
  // 물류 문서 진행현황이 덮는 9종 중 등록부에 없던 넷과, 후속 판정 5종 중 없던 둘.
  // 부팅 대조(DocumentTypeRegistryChecker)가 이 행들을 본다 — 마이그레이션이 아니다(I-5.md §4-5).
  // ⚠ inventory_transaction 의 PK 는 (id, business_date) 복합이라 id_column_name 한 칸과 안 맞는다.
  {
    code: 'MATERIAL_ISSUE_REQUEST',
    schema: 'logistics',
    table: 'material_issue_request',
    idColumn: 'material_issue_request_id',
  },
  { code: 'PICKING_ORDER', schema: 'logistics', table: 'picking_order', idColumn: 'picking_order_id' },
  {
    code: 'SUBCONTRACT_ISSUE',
    schema: 'logistics',
    table: 'subcontract_issue',
    idColumn: 'subcontract_issue_id',
  },
  {
    code: 'SUBCONTRACT_RECEIPT',
    schema: 'logistics',
    table: 'subcontract_receipt',
    idColumn: 'subcontract_receipt_id',
  },
  {
    code: 'INVENTORY_TRANSACTION',
    schema: 'inventory',
    table: 'inventory_transaction',
    idColumn: 'inventory_transaction_id',
  },
  {
    code: 'MATERIAL_CONSUMPTION',
    schema: 'production',
    table: 'material_consumption',
    idColumn: 'material_consumption_id',
  },
  // 반납 입고 원장(거래 유형·원천 MATERIAL_RETURN)이 반납 머리를 가리킨다(피처 019 · 마이그 20261127190000).
  { code: 'MATERIAL_RETURN', schema: 'production', table: 'material_return', idColumn: 'material_return_id' },
  // 채움 차감 원장(원천 WORK_ORDER_CLOSE_ADJUSTMENT · 거래 유형 CLOSE_FILL)이 소모 조정 기록을 가리킨다(피처 020 · 마이그 20261201090000).
  { code: 'WORK_ORDER_CLOSE_ADJUSTMENT', schema: 'production', table: 'work_order_close_adjustment', idColumn: 'work_order_close_adjustment_id' },
];

const NUMBERING_RULES = [
  {
    documentTypeCode: 'PRODUCTION_RESULT',
    pattern: 'PR-{YYMMDD}-{SEQ4}',
    resetCycleCode: 'DAILY',
  },
];

/**
 * 역할 프리셋 — REQ-PR-0015 확정 전까지 쓸 임시 골격.
 * 워크플로우 문서의 실제 담당 주체를 그대로 옮겼다. 고객이 부서·권한 범위를 확정하면
 * 이 표를 갈아끼운다.
 */
/**
 * 더는 쓰지 않는 코드 그룹. 값만 내리는 `retired` 와 달리 그룹째 내린다.
 * ⛔ 지우지 않는다 — 이미 그 값을 쓰고 있는 행이 있을 수 있고, 코드 값에는 FK 가 없어
 * 지우면 그 행이 가리키던 뜻이 사라진다.
 */
const RETIRED_GROUPS = [
  // 「계정 상태」 축이 APP_USER_STATUS(인사 상태)와 app_user.is_active 둘로 갈렸다.
  'USER_STATUS',
  // ⛔ 기능 권한은 공통코드가 아니다 — 「앱 기능 목록이라 고객이 W-06-06 에서 늘리거나
  // 지울 수 없다」(계약 GET /app/permissions). 값은 화면 코드와 1:1 이고 앱 상수에 있다
  // (src/common/permissions/permissions.ts · 117건). 여기 두면 고객이 편집할 수 있는
  // 것처럼 보이고, 편집해도 아무 효과가 없다.
  'PERMISSION',
  // ── 코드 사전(6d03a44)에 없는 그룹 — 계약 포인터 0 · 서버 참조 0 (재검토 §2-4) ──
  // enum 으로 승격돼 그룹이 필요 없어진 것. OPERATION_POLICY 의 정본은 계약 enum(CD-POLICY 5값)이고
  // baseline 마이그레이션이 넣은 14값·app.operation_policy 행은 그대로 둔다.
  'APPROVAL_TYPE',
  'APPROVER_TYPE',
  'DOCUMENT_TYPE',
  'OPERATION_POLICY',
  'PARTNER_ROLE_TYPE',
  'RESULT_SOURCE',
  // 사전에서 사라졌거나 다른 그룹과 겹치는 것 — INSPECTION_TYPE 은 QUALITY_INSPECTION_TYPE,
  // WORKER_STATUS 는 APP_USER_STATUS 와 같은 축이다. LOT_CONTROL_TYPE 은 item.lot_controlled 가 대신한다.
  'INSPECTION_DATA_TYPE',
  'INSPECTION_METHOD',
  'INSPECTION_TYPE',
  'LOT_CONTROL_TYPE',
  'MOLD_STATUS',
  'PRODUCTION_RESULT_STATUS',
  'RESET_CYCLE',
  'SAMPLING_METHOD',
  'WORKER_STATUS',
  // ⚠ LINE_TYPE·SERIAL_CONTROL_TYPE 도 사전에서 enum 이지만 서버가 검증에 읽는다 — 시스템 소유로 두고
  // 검증을 걷어 내는 날 함께 내린다. LOT_LIFECYCLE_TRANSITION·LOT_STATUS_TRANSITION 은 e2e 가 대조용으로 읽는다.
];

/**
 * 역할. 설계 확정 4종(`design/schema/generators/권한목록.md` · 사용자 결정 2026-09-01).
 * 고객이 운영 중 늘리고 고치고 지운다 — ⭐ 화면 동작은 역할 «이름»이 아니라 권한에 걸리므로
 * 이 넷은 출발점일 뿐이다.
 *
 * ⛔ 권한은 부트스트랩에 필요한 것만 심는다. 역할별 권한 배분은 업무 결정이고 설계가 매트릭스를
 * 내려 준 적이 없다 — 여기서 지어내면 그것이 사실상의 정책이 된다. 나머지는 관리자가
 * `W-CO-02` 에서 부여한다.
 */
const ROLES = [
  {
    code: 'ROLE_WORKER',
    name: '실무자',
    permissions: [],
  },
  {
    code: 'ROLE_SITE_MGR',
    name: '현장 관리자',
    permissions: [],
  },
  {
    code: 'ROLE_EXEC_MGR',
    name: '경영 관리자',
    permissions: [],
  },
  {
    // ⛔ 앞의 셋이 없으면 아무도 아무 권한을 줄 수 없다 — 로그인하고, 비밀번호를 바꾸고,
    // 권한을 부여하는 최소 집합이다(권한목록.md 「최초 관리자」).
    //
    // 다음 열하나는 파이널 루틴 REG-ALL-01·PLAN-WO-01 에서 «없어서 막혔던» 자리다 —
    // 단말 등록(W-CO-06)과 ERP W/O → 계획·MES W/O 전개 → 4M·기본 위치 → 확정·배포
    // → 추가 출고요청, 그리고 그 앞에 서야 하는 마스터(공정·라우팅·설비·위치·BOM 매핑).
    // 교육·테스트 서버는 초기화 뒤 이 계정 하나로 화면을 도는데, 권한이 셋뿐이면
    // 단말 생성부터 403 이라 시나리오가 서지 않는다.
    // 마지막 W-CO-08 은 창고 배치도 — 도면 올리기·배치도 저장이 이 권한이다(#652).
    //
    // 그다음 일곱(W-04-01·02·03·04·12 · W-01-13 · W-01-07)은 파이널 루틴 SHIP-FINAL-01
    // (2026-09-17)에서 «없어서 막혔던» 자리다 — 출하작업지시 편성 → OQC 판정 → 출하 처리 →
    // 출하 확정과, 그 결과를 대조하는 재고 현황·물류 문서 진행현황. 열다섯이면 W-04-01
    // 첫 제출부터 403 이라 제품 출하 시나리오가 서지 않는다.
    // ⛔ 운영 배포도 같은 시드를 쓴다 — 고객이 역할을 나누면 W-CO-02 화면에서 조정한다.
    //    `seedRoles` 는 목록에 없는 부여를 지우지 않아 «더한» 것은 살아남지만, 여기 적힌
    //    권한들은 시드를 다시 돌 때마다 되살아난다 — 고객이 이 중 하나를 떼려면 역할을 나눈다.
    code: 'ROLE_SYS_ADMIN',
    name: '시스템 운영자',
    permissions: [
      'W-CO-01',
      'W-CO-02',
      'W-CO-10',
      'W-CO-06',
      'W-02-01',
      'W-02-02',
      'W-02-03',
      'W-02-04',
      'W-02-10',
      'W-05-11',
      'W-05-12',
      'W-06-01',
      'W-06-05',
      'W-06-07',
      'W-CO-08',
      'W-04-01',
      'W-04-02',
      'W-04-03',
      'W-04-04',
      'W-04-12',
      'W-01-13',
      'W-01-07',
      // 관리웹 PQC 검사 등록·조회(omf-all-around#107 · 장부 P-51) — 설계 밖 화면이라 시드가
      // 주지 않으면 아무도 메뉴를 볼 수 없다.
      'W-03-11',
      // 알림 연결 설정·발송 이력(omf-all-around#160 · 장부 P-92) — 같은 이유다.
      'W-CO-12',
      'W-CO-13',
      // 인계작업 알림 설정(omf-all-around#190 · 장부 P-134) — 같은 이유다.
      'W-CO-14',
      // 출고 요청 현황·공장 근무일 설정(피처 003 · omf-all-around#66) — 같은 이유다.
      'W-02-11',
      'W-CO-15',
      // 자동 마감 설정(사용자 결정 2026-12-29) — 같은 이유다. 기존 W-CO-15 보유 역할은 마이그 20261229160000 이 준다.
      'W-CO-16',
      // 생산 창고 보충(피처 004 · omf-all-around#230) — 같은 이유다.
      'W-02-12',
      // 검사표 기준(omf-all-around#89 · 장부 P-102) — 설계 밖 화면이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      'W-06-24',
      // 제품 검사표 조회·출력(omf-all-around#89 · 장부 P-102) — 설계 밖 화면이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      'W-03-13',
      // 제품 검사표 서명·승인(#89 · 장부 P-102) — 설계 밖 권한이라 시드가 주지 않으면 아무도 서명할 수 없다.
      'W-03-14',
      // 「ERP 연동 현황·이력」 묶음의 첫 탭 — 연동 기록·실패 재처리(사용자 결정 2026-10-20 · 장부 P-71).
      'W-06-10',
      // 관리웹 ERP 데이터 조회 여덟(W-06-16~23 · 시스템 관리 > ERP 연동 현황·이력의 탭 · 장부 P-71) —
      // ERP 받기를 갖추며 생긴 설계 밖 화면이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      'W-06-16',
      'W-06-17',
      'W-06-18',
      'W-06-19',
      'W-06-20',
      'W-06-21',
      'W-06-22',
      'W-06-23',
      // LOT 생산 이력 조회(장부 P-119) — 설계 밖 화면이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      'W-02-09',
      // 자재 기준 생산 추적·제품 기준 역추적(피처 015 · omf-all-around#355) — 같은 이유다. 기존 W-02-09 보유 역할은 마이그 20261125090000 이 준다.
      'W-02-13',
      'W-02-14',
      // 자재 LOT 운영 구조 변경(피처 005 · omf-all-around#254) — 설계 밖 화면·권한이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      // 기존 역할에 덧붙이는 부여(W-01-01 → W-01-15, W-01-09 → W-01-16, M-01-01 → M-01-03)는 마이그 20261112090000 이 한다.
      'W-01-14',
      'W-01-15',
      'W-01-16',
      'M-01-03',
      // 교대 관리(omf-all-around#318) — 설계 밖 화면이라 시드가 주지 않으면 아무도 메뉴를 볼 수 없다.
      // 기존 W-CO-15(공장 근무일 설정) 보유 역할은 마이그 20261125170000 이 준다.
      'W-06-26',
      // W/O 최종 마감(피처 017 · omf-all-around#363) — 설계 밖 권한이라 시드가 주지 않으면 아무도 최종 마감할 수 없다.
      // 기존 W-02-05 보유 역할은 마이그 20261129100000 이 준다.
      'W-02-05-FINAL',
      // 반제품 조정(피처 018 · omf-all-around#365) — 설계 밖 권한. 남은 수량을 줄이는 일이라 마이그 20261202100000 도 시스템 관리자에게만 준다.
      'W-03-01-WIP-ADJ',
      // 재고 직접 등록(omf-all-around#376) — 설계 밖 화면. 마이그 20261202160000 도 시스템 관리자에게만 준다.
      'W-01-17',
    ],
  },
];

/** 더는 쓰지 않는 역할. 부여 기록은 지우지 않고 역할만 내린다(계약 `:deactivate` 와 같은 뜻). */
const RETIRED_ROLES = [
  'SYSTEM_ADMIN',
  'PRODUCTION_MANAGER',
  'QUALITY_MANAGER',
  'EQUIPMENT_MANAGER',
  'LOGISTICS_MANAGER',
  'VIEWER',
];

/**
 * 기본 단위(UoM). 품목·로케이션 수용량이 참조한다.
 * decimal_scale = 수량 소수 자릿수(DB 제약 0~6).
 */
const UOMS = [
  { code: 'EA', name: '개', scale: 0 },
  { code: 'KG', name: '킬로그램', scale: 3 },
  { code: 'G', name: '그램', scale: 3 },
  { code: 'M', name: '미터', scale: 3 },
  { code: 'BOX', name: '박스', scale: 0 },
  { code: 'PLT', name: '파렛트', scale: 0 },
  // ERP 단위를 글자 그대로 둔다 — 실적을 ERP 로 돌려보낼 때 G·EA 로 바꿔 두면 되돌려야 한다.
  // 이름은 운영 초기 데이터(`deploy/seed/mes-initial-data.sql`)와 같게 — 둘 다 돌아도 덮지 않게.
  { code: 'GR', name: '그램(ERP)', scale: 3 },
  { code: 'PC', name: '개(ERP)', scale: 0 },
  { code: 'M2', name: '제곱미터', scale: 3 },
  { code: 'SH', name: '장', scale: 0 },
];

async function main(): Promise<void> {
  for (const uom of UOMS) {
    await prisma.uom.upsert({
      where: { uom_code: uom.code },
      update: { uom_name: uom.name, decimal_scale: uom.scale, is_active: true },
      create: { uom_code: uom.code, uom_name: uom.name, decimal_scale: uom.scale },
    });
  }
  // eslint-disable-next-line no-console
  console.log(`seeded UOM (${UOMS.length})`);

  for (const group of SEED) {
    const isSystemOwned = group.isSystemOwned ?? false;
    const retired = group.retired ?? [];

    // 같은 코드가 values와 retired에 함께 있으면 방금 세운 값을 곧바로 내린다 — 물러남이
    // upsert 뒤에 돌기 때문이다. 로그는 「9 values」로 정상처럼 보여 눈에 띄지 않으므로
    // 여기서 세운다.
    const conflicting = group.values.filter((value) => retired.includes(value.code));
    if (conflicting.length > 0) {
      throw new Error(
        `${group.groupCode}: ${conflicting.map((value) => value.code).join(', ')} 가 values와 retired에 함께 있다`,
      );
    }

    const saved = await prisma.code_group.upsert({
      where: { group_code: group.groupCode },
      update: { group_name: group.groupName, is_active: true, is_system_owned: isSystemOwned },
      create: {
        group_code: group.groupCode,
        group_name: group.groupName,
        is_system_owned: isSystemOwned,
      },
    });

    for (const value of group.values) {
      const names = value.nameVi === undefined ? {} : { name_ko: value.codeName, name_vi: value.nameVi };
      await prisma.code_value.upsert({
        where: {
          code_group_id_code: { code_group_id: saved.code_group_id, code: value.code },
        },
        update: { ...names, code_name: value.codeName, display_order: value.order, is_active: true },
        create: {
          code_group_id: saved.code_group_id,
          code: value.code,
          ...names,
          code_name: value.codeName,
          display_order: value.order,
        },
      });
    }

    // 물러난 값을 내린다. upsert만으로는 목록에서 뺀 값이 DB에 그대로 남는다.
    const retiredCount = retired.length
      ? (
          await prisma.code_value.updateMany({
            where: { code_group_id: saved.code_group_id, code: { in: retired }, is_active: true },
            data: { is_active: false },
          })
        ).count
      : 0;

    const marks = [isSystemOwned ? '시스템 소유' : '', retiredCount ? `물러남 ${retiredCount}` : '']
      .filter(Boolean)
      .join(' · ');
    // eslint-disable-next-line no-console
    console.log(
      `seeded ${group.groupCode} (${group.values.length} values${marks ? ` · ${marks}` : ''})`,
    );
  }

  // 쓰지 않는 코드 그룹을 내린다. 값과 달리 그룹째다 — 값만 내리면 빈 그룹이 화면의
  // 그룹 선택 목록에 남는다.
  const retiredGroups = await prisma.code_group.updateMany({
    where: { group_code: { in: RETIRED_GROUPS }, is_active: true },
    data: { is_active: false },
  });
  if (retiredGroups.count > 0) {
    // eslint-disable-next-line no-console
    console.log(`retired code group ${retiredGroups.count}`);
  }

  await seedEntityTypes();
  await seedSystemProcesses();
  await seedNumberingRules();
  await seedRoles();
  await seedAdmin();
}

/** 수입·출하검사 공정 — 서버 `defect-record-write.service.ts` 의 IQC·OQC 기본 공정과 같은 값이다. */
const SYSTEM_PROCESSES = [
  { code: 'IQC', name: '수입검사' },
  { code: 'OQC', name: '출하검사' },
] as const;

/**
 * 시스템이 아는 공정(omf-all-around#106 · 2026-10-16 결정 ④). 수입·출하검사(IQC·OQC) 단계 불량은 발생·검출
 * 공정을 이 공정으로 남긴다 — `defect_record` 의 두 공정 칸이 NOT NULL 이라서다(스키마 변경 없음).
 * 공정은 공장마다 있어 공장마다 같은 코드로 둔다(사용자 결정 2026-12-16).
 * ⛔ 이미 있으면 건드리지 않는다 — 고객이 이름을 바꿨을 수 있다. 운영 DB 는 마이그레이션
 *    `20261216120000_process_plant` 가 공장마다 채운다.
 */
async function seedSystemProcesses(): Promise<void> {
  for (const plant of await prisma.plant.findMany({ select: { plant_id: true } })) {
    for (const { code, name } of SYSTEM_PROCESSES) {
      await prisma.process.upsert({
        where: { plant_id_process_code: { plant_id: plant.plant_id, process_code: code } },
        update: {},
        create: { plant_id: plant.plant_id, process_code: code, process_name: name, process_type_code: 'INSPECTION' },
      });
    }
  }
  // eslint-disable-next-line no-console
  console.log('seeded system processes (IQC · OQC)');
}

async function seedEntityTypes(): Promise<void> {
  for (const entity of ENTITY_TYPES) {
    await prisma.entity_type_registry.upsert({
      where: { entity_type_code: entity.code },
      update: {
        schema_name: entity.schema,
        table_name: entity.table,
        id_column_name: entity.idColumn,
        is_active: true,
      },
      create: {
        entity_type_code: entity.code,
        schema_name: entity.schema,
        table_name: entity.table,
        id_column_name: entity.idColumn,
      },
    });
  }
  // eslint-disable-next-line no-console
  console.log(`seeded entity_type_registry (${ENTITY_TYPES.length})`);
}

/**
 * 전역 채번규칙. numbering_rule에는 유니크 제약이 없어 upsert를 쓸 수 없으므로
 * (문서유형 × 전역) 조합을 직접 찾아 없을 때만 만든다 — 시드를 다시 돌려도 늘지 않는다.
 */
async function seedNumberingRules(): Promise<void> {
  for (const rule of NUMBERING_RULES) {
    const existing = await prisma.numbering_rule.findFirst({
      where: {
        document_type_code: rule.documentTypeCode,
        plant_id: null,
        lot_type_code: null,
      },
    });

    if (existing) {
      await prisma.numbering_rule.update({
        where: { numbering_rule_id: existing.numbering_rule_id },
        data: { pattern: rule.pattern, reset_cycle_code: rule.resetCycleCode, is_active: true },
      });
    } else {
      await prisma.numbering_rule.create({
        data: {
          document_type_code: rule.documentTypeCode,
          pattern: rule.pattern,
          reset_cycle_code: rule.resetCycleCode,
        },
      });
    }

    // eslint-disable-next-line no-console
    console.log(`seeded 채번규칙 ${rule.documentTypeCode} (${rule.pattern})`);
  }
}

/**
 * 최초 관리자 부트스트랩.
 *
 * 비밀번호는 비어 있지 않은 ADMIN_INITIAL_PASSWORD로 주고, 없거나 빈 문자열이면
 * 무작위 생성해 **1회만** 출력한다.
 * 하드코딩된 기본 비밀번호를 두지 않기 위해서다 — 그런 값은 운영까지 그대로 살아남는다.
 * 설치 시 관리자가 확정한 값을 계속 쓸 수 있도록 최초 비밀번호 변경은 강제하지 않는다.
 *
 * 해시 형식은 src/auth/password.service.ts와 같아야 한다(scrypt$N$r$p$salt$hash).
 */
/**
 * 역할·권한 매핑. **admin 존재 여부와 무관하게 매번 돌아야 한다** —
 * 권한 코드가 바뀌었는데 seedAdmin의 early-return에 묶여 있으면 기존 설치가 갱신되지 않는다.
 *
 * 목록에 없는 권한은 지운다. 그러지 않으면 권한을 회수해도 예전 부여가 남는다.
 */
async function seedRoles(): Promise<void> {
  for (const role of ROLES) {
    const saved = await prisma.role.upsert({
      where: { role_code: role.code },
      update: { role_name: role.name, is_active: true },
      create: { role_code: role.code, role_name: role.name },
    });

    for (const code of role.permissions) {
      await prisma.role_permission.upsert({
        where: { role_id_permission_code: { role_id: saved.role_id, permission_code: code } },
        update: {},
        create: { role_id: saved.role_id, permission_code: code },
      });
    }
    // ⛔ 목록에 없는 부여를 지우지 않는다. 역할별 권한은 고객이 W-CO-02 에서 정하는
    // 것이고(설계 확정 2026-09-01), 지우면 시드를 다시 돌릴 때마다 그 설정이 날아간다.
    // 시드는 부트스트랩에 필요한 것이 «있는지»만 본다.

    // eslint-disable-next-line no-console
    console.log(`seeded role ${role.code} (${role.permissions.length} permissions)`);
  }

  // 쓰지 않는 역할은 내리기만 한다. 계약이 그렇게 정했다 — 「중지된 역할은 권한 판정에서
  // 제외되고 부여 기록은 지우지 않는다. 지우면 다시 켰을 때 누구에게 줬는지가 사라진다」
  // (POST /app/roles/{roleId}:deactivate).
  const retired = await prisma.role.updateMany({
    where: { role_code: { in: RETIRED_ROLES }, is_active: true },
    data: { is_active: false },
  });
  if (retired.count > 0) {
    // eslint-disable-next-line no-console
    console.log(`retired role ${retired.count}`);
  }
}

async function seedAdmin(): Promise<void> {
  const LOGIN_ID = 'admin';
  const existing = await prisma.app_user.findUnique({
    where: { login_id: LOGIN_ID },
    include: { user_credential: true },
  });
  const admin =
    existing ??
    (await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '시스템 관리자', status_code: 'EMPLOYED' },
    }));

  // ⛔ 역할 부여는 «자격증명이 이미 있어도» 돈다. 역할 코드가 바뀐 판(6종 → 확정 4종)에서
  // 여기서 돌아 나가면 기존 설치의 관리자가 내려간 역할만 쥔 채 유효 권한 0이 되고,
  // 그러면 아무도 아무 권한을 줄 수 없다(권한목록.md 「최초 관리자」).
  const adminRole = await prisma.role.findUniqueOrThrow({ where: { role_code: 'ROLE_SYS_ADMIN' } });
  await prisma.user_role.upsert({
    where: { app_user_id_role_id: { app_user_id: admin.app_user_id, role_id: adminRole.role_id } },
    update: {},
    create: { app_user_id: admin.app_user_id, role_id: adminRole.role_id },
  });

  if (existing?.user_credential) {
    // eslint-disable-next-line no-console
    console.log('admin 자격증명이 이미 있어 비밀번호는 그대로 두고 역할만 맞췄다');
    return;
  }

  const configuredPassword = process.env.ADMIN_INITIAL_PASSWORD;
  const password =
    configuredPassword && configuredPassword.length > 0
      ? configuredPassword
      : randomBytes(12).toString('base64url');
  const salt = randomBytes(16);
  const derived = await new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 64, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 2 ** 15 * 8 * 2 }, (e, d) =>
      e ? reject(e) : resolve(d),
    ),
  );
  const hash = ['scrypt', 2 ** 15, 8, 1, salt.toString('base64'), derived.toString('base64')].join('$');

  await prisma.user_credential.create({
    data: { app_user_id: admin.app_user_id, password_hash: hash, must_change_password: false },
  });

  // eslint-disable-next-line no-console
  console.log(
    configuredPassword
      ? 'seeded admin (비밀번호=ADMIN_INITIAL_PASSWORD, 변경 강제 없음)'
      : `seeded admin — 초기 비밀번호: ${password}  ← 지금 기록하십시오. 다시 표시되지 않습니다.`,
  );
}

main()
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());
