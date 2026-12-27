/**
 * POP [화면 이동] 후보 — 단말의 공정 매핑 플래그로 화면을 가른다(D3).
 *
 * ⭐ P-10 이 이 자리를 열면서 「생산 등 다른 화면 코드는 **공정 매핑 플래그와 화면 권한의
 * 관계가 별도로 정의될 때까지** 반환하지 않는다」로 `['P-01-01']` 고정을 남겼다. 그 정의가
 * 여기다 — WIP-CHAIN-01 에서 키오스크(주소창 없음)로는 작업 시작·투입·실적으로 갈 길이
 * 아예 없다는 것이 드러났다(D3).
 *
 * ⛔ **계약에 근거가 없다.** 이 오퍼레이션 자체가 설계 사본에 없고(P-10), 화면 코드 ↔ 플래그
 * 대응을 적은 설계 문서도 없다(실측: `plan-uiux.md` U22~U26 은 «슬라이스 ↔ 화면» 표이고
 * 플래그 열이 없다). 문의 050 이 적은 「`can_return_material` 을 소비하는 화면 0건」은 피처 019 가
 * POP 반납 입고(P-01-03)로 닫았다.
 * ⇒ 아래 표는 **서버가 세운 것**이다. 근거는 셋뿐이고 그 밖을 지어내지 않았다:
 *   ⓐ 플래그 이름이 화면의 일과 같은 것(`can_input_result` ↔ 생산 실적)
 *   ⓑ 서버가 실제로 그 플래그로 막는 자리(`can_start_work` ↔ 작업 시작 · `can_print_label`
 *      ↔ 생산 LOT 라벨·개체 발번)
 *   ⓒ 플래그 축이 없는 화면은 **항상** 담는다 — 없는 축으로 막으면 「판정할 수 없음」을
 *      「거부」로 처리하는 것이 된다(공유계약 F-6 의 반대 방향).
 *
 * ⛔ 화면 목록의 정본은 클라이언트 `apps/web/src/patterns/pop-screen-catalog.ts` 다. 진입
 * 화면 `P-CO-01` 은 담지 않는다(그 화면으로 가는 길은 [사용자 전환]이다).
 */

/** `mdm.terminal_process` 의 8플래그 중 화면 판정에 쓰는 이름. */
export type TerminalProcessFlag =
  | 'can_start_work'
  | 'can_input_material'
  | 'can_input_result'
  | 'can_input_inspection'
  | 'can_print_label'
  | 'can_complete_work'
  | 'can_return_material';

/**
 * 화면 하나가 요구하는 플래그. `null` 이면 축이 없어 «항상» 담는다. 배열이면 그중 «하나라도» 켜지면 담는다.
 */
export interface PopScreenRequirement {
  code: string;
  flag: TerminalProcessFlag | readonly TerminalProcessFlag[] | null;
  /** 참이면 창고가 지정된 단말에도 플래그와 무관하게 담는다. */
  orWarehouse?: true;
}

/**
 * 화면 ↔ 플래그. 순서는 클라이언트 카탈로그 순서 그대로다 — 목록의 차례가 화면마다 흔들리면
 * 작업자가 버튼 자리를 외울 수 없다.
 */
export const POP_SCREEN_REQUIREMENTS: readonly PopScreenRequirement[] = [
  // ⭐ `P-01-01` 만 「항상」이다(사용자·통합 담당 결정 2026-09-15). P-10 이 이 화면을 연 근거가
  //    「이미 그 **공장** POP 로 자재 LOT·라벨 API 사용이 허용된 화면」이라 **공장 축**이고,
  //    실제로 서버는 자재 LOT 라벨을 공정 플래그로 막지 않는다(`can_print_label` 을 보는 자리는
  //    «생산» LOT 라벨과 개체 발번 둘뿐이다). 공정으로 막으면 화면 목록이 API 보다 엄격해진다.
  { code: 'P-01-01', flag: null },
  // ⭐ 분할 LOT 라벨(사용자 결정 2026-12-10)은 창고 화면이라 공정 플래그 축이 없다 — 창고 POP 은 공정이 0개다. 서버의 분할 LOT
  //    목록·자재 LOT 라벨 발행도 공정 플래그를 보지 않는다. 대신 «창고가 지정된» POP 단말에만 보인다 — 거르기는 P-06-02 와 같은 자리다.
  { code: 'P-01-02', flag: null },
  // ⭐ 반납 입고(피처 019)는 창고 화면이다(사용자 결정 2026-12-10) — 공정 플래그 축이 없고 «창고가 지정된» POP 단말에만 보인다
  //    (P-01-02 와 같은 자리에서 거른다). 서버 반납 입고 API 도 같은 축이다(`terminal-material-return-scope.ts`).
  //    ⛔ 반납 처리(P-02-16)는 생산 현장 화면이라 「반납 가능」 그대로다.
  { code: 'P-01-03', flag: null },
  // ⭐ W/O 목록(작업 시작) — 작업 시작·자재 투입·실적 입력 중 «하나라도» 켠 단말에 보인다(피처 017 FR-001 · T056,
  //    사용자 결정 2026-11-30). 키오스크에서 투입만·실적만 켠 단말이 W/O 를 고를 길이 이 화면뿐이라서다.
  //    W/O 단위 조회(`terminal-work-order-read-scope.ts` 의 `ownWorkOrder`)·목록(`workOrderListWhere`)도 같은 세 플래그다.
  //    ⛔ 「작업 시작」·중단(`:hold`·`:resume`) 저장은 여전히 `can_start_work` 만 받는다
  //    (`terminal-production-scope.ts` 의 `ownWorkOrder`).
  { code: 'P-02-01', flag: ['can_start_work', 'can_input_material', 'can_input_result'] },
  { code: 'P-02-03', flag: 'can_input_material' },
  { code: 'P-02-04', flag: 'can_input_result' },
  { code: 'P-02-10', flag: 'can_start_work' },
  { code: 'P-02-11', flag: 'can_input_material' },
  // 긴급 W/O 는 플래그 축이 없다 — 긴급은 매핑 밖의 일을 여는 화면이다.
  { code: 'P-02-12', flag: null },
  // ⭐ 자재 불량 등록(장부 P-52) — 품질 POP 화면이라 검사 입력 공정 단말에만 연다(사용자 결정 2026-10-16).
  { code: 'P-02-14', flag: 'can_input_inspection' },
  // ⭐ 제품 검사표 입력(장부 P-102) — 품질 POP 화면이라 검사 입력 공정 단말에만 연다(P-02-14 와 같다).
  { code: 'P-02-15', flag: 'can_input_inspection' },
  // ⭐ 반납 처리(피처 020 · omf-all-around#370) — 현장 반납은 「반납 가능」 단말에만(FR-014). 서버 현장 반납 API 도
  //    같은 플래그로 POP 을 막는다(`terminal-material-return-scope.ts`).
  { code: 'P-02-16', flag: 'can_return_material' },
  // ⭐ 작업 이력(사용자 결정 2026-12-09) — 설계 밖 클라이언트 화면이다. 마감된 W/O 와 진행 중 W/O 를 조회만 하고 생산 LOT 라벨을 다시 찍는다.
  //    W/O 목록(P-02-01)이 보이는 단말에 함께 준다 — 서버의 이력 목록(`workHistory=true`)도 같은 세 플래그의 공정으로 POP 을 받는다(`workOrderListWhere`).
  { code: 'P-02-17', flag: ['can_start_work', 'can_input_material', 'can_input_result'] },
  { code: 'P-04-03', flag: 'can_input_result' },
  // ⭐ OQC 출하검사 판정(장부 P-80) — 검사 입력 공정 단말에만 연다(사용자 결정 2026-10-16).
  //    생산 단말에 출하검사가 보이지 않게 하려는 것이라 «항상»이 아니다.
  { code: 'P-04-06', flag: 'can_input_inspection' },
  // ⭐ 출하 완료(피처 010 · omf-all-around#305) — 공장 축이라 «항상»이다. 서버 `:complete` 는 POP 단말·공장만 보고
  //    공정 플래그를 보지 않는다 — 공정으로 막으면 화면 목록이 API 보다 엄격해진다(P-01-01 과 같은 이유).
  { code: 'P-04-07', flag: null },
  // ⭐ 생산 LOT 분리(피처 013) — 분리하면 라벨 두 장이 나온다. 서버가 분리 가족 LOT 의 생산 LOT 라벨을 이 플래그로 낸다(D-7).
  { code: 'P-04-08', flag: 'can_print_label' },
  // 출하 이력(사용자 결정 2026-12-09) — 조회만 한다. 출하 완료(P-04-07)와 같은 공장 축이라 «항상»이다.
  { code: 'P-04-09', flag: null },
  // 검사 이력(사용자 결정 2026-12-09) — 출하검사(OQC) 판정을 다시 본다. OQC 출하검사(P-04-06)가 보이는 단말에 함께 연다.
  { code: 'P-04-10', flag: 'can_input_inspection' },
  // 생산 창고 OQC(사용자 결정 2026-12-16) — 출하작업지시 전에 LOT 을 판정한다. OQC 출하검사(P-04-06)와 같은 단말에 연다.
  { code: 'P-04-11', flag: 'can_input_inspection' },
  // 공구·비가동은 공정 매핑과 무관한 설비 축이다.
  { code: 'P-05-01', flag: null },
  { code: 'P-05-02', flag: null },
  // ⭐ P-05-03(금형 QR 라벨 발행 · 사용자 지시 2026-12-11)은 설계 밖 클라이언트 화면이다. 툴 QR 라벨(TOOL_LABEL · 대상 MOLD)과
  //    설비 QR 라벨(EQUIPMENT_LABEL · 대상 EQUIPMENT · 사용자 결정 2026-12-26)을 찍는다.
  //    공장 축이라 항상이다 — 서버는 툴 라벨 발행을 공정 플래그로 막지 않는다(P-06-01 과 같은 이유).
  { code: 'P-05-03', flag: null },
  // ⭐ P-06-01(창고 적재 위치 라벨 발행)은 설계 밖 클라이언트 화면이다(장부 P-28). P-01-01(자재LOT
  //    등록·라벨 발행)처럼 **공장 축** → 항상이다 — 서버는 위치 라벨 발행을 공정 플래그로 막지
  //    않는다. `terminal.location_id` 는 선택값인 설치 위치라 축으로 쓰지 않는다.
  { code: 'P-06-01', flag: null },
  // ⭐ P-06-02(재고 조회 · 사용자 결정 2026-12-02)도 설계 밖 클라이언트 화면이고 공정 플래그 축이 없다. 대신 «창고가 지정된» POP 단말에만
  //    보인다 — 그 거르기는 단말 행(`terminal.warehouse_id`)을 읽는 `TerminalService.accessibleScreenCodes` 가 한다. 서버의 재고 잔액
  //    조회도 같은 기준으로 POP 을 받는다(`terminal-inventory-scope.ts`).
  { code: 'P-06-02', flag: null },
  // ⭐ 직접 등록 LOT 라벨(omf-all-around#376) — 생산 · 반제품 라벨이 섞여 나오고 서버가 그 라벨을 라벨 공정 단말에 낸다.
  //    창고가 지정된 단말에도 연다(사용자 결정 2026-12-15) — 창고 POP 은 공정이 0개다. 목록은 단말 창고로 고정되고, 서버가 그 창고에
  //    지금 재고가 있는 LOT 의 생산 LOT 라벨을 라벨 공정 없이 낸다(`document-issue-terminal-permission.ts`).
  { code: 'P-06-03', flag: 'can_print_label', orWarehouse: true },
  // ⭐ P-06-04(라벨 발행 이력 · 사용자 결정 2026-12-09)도 설계 밖 조회 화면이다 — 공장 축이라 모든 POP 에 보인다(서버가 단말 공장의 라벨만 낸다).
  { code: 'P-06-04', flag: null },
  // ⭐ P-06-05(출고 요청 · 사용자 결정 2026-12-25)도 설계 밖 조회 화면이다 — P-06-02 처럼 «창고가 지정된» POP 단말에만 보인다.
  //    피킹은 PDA 가 하고 이 화면은 그 창고의 피킹 지시 목록 · 상세를 읽기만 한다(`terminal-logistics-scope.ts`).
  { code: 'P-06-05', flag: null },
];

/** 판정에 들어가는 한 행 — 단말의 공정 하나가 가진 플래그들. */
export type TerminalProcessFlags = Readonly<Record<TerminalProcessFlag, boolean>>;

/**
 * ⭐ **공정 행 중 «하나라도» 참이면 그 화면을 담는다.** 단말에 공정이 여럿 매핑되면 그중
 * 어느 공정으로는 그 일을 할 수 있다는 뜻이고, 화면은 그 안에서 W/O 를 다시 고르기 때문이다.
 * ⛔ 행이 0개인 단말은 축 없는 화면만 받는다 — 「매핑이 없다」를 「무엇이든 된다」로 읽지 않는다.
 */
export function accessibleScreenCodes(rows: readonly TerminalProcessFlags[], hasWarehouse = false): string[] {
  return POP_SCREEN_REQUIREMENTS.filter(({ flag, orWarehouse }) => {
    if (flag === null) return true;
    if (orWarehouse === true && hasWarehouse) return true;
    const any: readonly TerminalProcessFlag[] = typeof flag === 'string' ? [flag] : flag;
    return rows.some((row) => any.some((name) => row[name] === true));
  }).map(({ code }) => code);
}
