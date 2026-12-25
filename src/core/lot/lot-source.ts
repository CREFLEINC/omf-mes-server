/**
 * 선발행 슬롯의 `lot.source_type_code`. 도메인 둘(`trace` 조회 · `production` 조회)과
 * `:release` 가 같은 문자열을 봐야 해서 코어가 한자리에서 든다 — 시드
 * `LOT_SOURCE_TYPE` 은 `isSystemOwned` 라 시드가 값의 등록부인데 이 값은 코드가 먼저
 * 쓰기 시작했다(문의 036 · 이 PR 이 시드에 함께 등재한다).
 */
export const WORK_ORDER_LOT_SOURCE = 'WORK_ORDER';

/**
 * 처분 «선별»이 떼어 낸 불량분 LOT 의 원천 — `source_id` 는 원 LOT 이다(omf-all-around#108 · P-53).
 * 시드 `LOT_SOURCE_TYPE` 에 함께 등재한다(마이그 20261020110000).
 */
export const LOT_SPLIT_SOURCE = 'LOT_SPLIT';

/**
 * 미리 만든 자재 관리 LOT 의 원천 — `source_id` 는 발행 묶음(`trace.material_lot_batch`)이다(피처 005 R-3).
 * PDA 입하가 원천을 입하 줄로 바꾼다 — 그래서 이 원천으로 남은 LOT 은 아직 입하되지 않았거나 폐기된 것이다.
 */
export const MATERIAL_LOT_BATCH_SOURCE = 'MATERIAL_LOT_BATCH';

/** 부분 출고가 떼어 낸 분할 LOT 의 원천 — `source_id` 는 출고 라인이다(피처 008 R-4). 입고 쪽 `LOT_SPLIT` 과 갈라 둔다. */
export const GOODS_ISSUE_SPLIT_SOURCE = 'GOODS_ISSUE_SPLIT';

/** 피킹 확인 때 떼어 낸 봉지 LOT 의 원천 — `source_id` 는 그 봉지를 집은 피킹 라인이다(사용자 결정 2026-12-21). 출고 때 다시 나누지 않는다. */
export const PICKING_SPLIT_SOURCE = 'PICKING_SPLIT';

/**
 * 자재 LOT 에서 떼어 낸 분할 LOT 의 원천 — 부분 출고 분할 · 피킹 때 나눈 소포장. 라벨 목록·원래 LOT 라벨 수량·재발행 사유가 함께 센다.
 * ⚠ 되돌린(폐번 `VOIDED`) 소포장은 원래 LOT 으로 합쳐졌다 — 세는 쪽이 생애로 뺀다.
 */
export const MATERIAL_SPLIT_SOURCES = [GOODS_ISSUE_SPLIT_SOURCE, PICKING_SPLIT_SOURCE] as const;

/** POP 생산 LOT 분리(P-04-08)가 떼어 낸 자식 LOT 의 원천 — `source_id` 는 분리 기록(`trace.product_lot_split`)이다(피처 013). */
export const PRODUCT_LOT_SPLIT_SOURCE = 'PRODUCT_LOT_SPLIT';

/** 재작업에서 못 고친 수량을 떼어 낸 불량 LOT 의 원천 — `source_id` 는 생산 실적이다(사용자 결정 2026-12-17). 확인할 분리 기록은 없다. */
export const REWORK_SPLIT_SOURCE = 'REWORK_SPLIT';

/** 생산 창고 OQC 합격 판정에서 뺀 불량 LOT 의 원천 — `source_id` 는 그 판정(`quality.inspection_result`)이다(사용자 결정 2026-12-25). */
export const OQC_REMOVAL_SPLIT_SOURCE = 'OQC_REMOVAL_SPLIT';

/** 생산 LOT 을 둘로 나눈 자식의 원천 — 원래 LOT 의 라벨 수량에서 빠지고 같은 W/O 의 LOT 으로 센다. */
export const PRODUCT_SPLIT_SOURCES = [PRODUCT_LOT_SPLIT_SOURCE, REWORK_SPLIT_SOURCE, OQC_REMOVAL_SPLIT_SOURCE] as const;

/**
 * 재고 직접 등록(omf-all-around#376)이 만든 LOT 의 원천 — `source_id` 는 등록 기록(`inventory.stock_direct_registration`)이다.
 * 검사를 마친 물건을 등록하므로 정상으로 서고, 반제품이면 등록 수량이 실적 자리에 선다(`wipQuantitySqlText`).
 */
export const STOCK_DIRECT_REGISTRATION_SOURCE = 'STOCK_DIRECT_REGISTRATION';
