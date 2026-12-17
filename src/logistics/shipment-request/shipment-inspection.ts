/**
 * 출하검사 5값 — 계약 `ShipmentRequest.shippingInspectionStatusCode`(헤더 required 칸) **와**
 * `ShipmentLotAllocation.oqcPassed` 를 **한 함수**로 낸다(I-22 §5-2 · R-5·R-10).
 *
 * ⛔⛔ `oqcPassed` 를 LOT 축만으로 따로 내면 안 된다(R-10) — OQC 를 «헤더 대상»으로 낸 작업지시에서
 *    `W-04-02` 는 「합격」, `W-04-04` 는 통과인데 `P-04-02` 의 `oqcPassed` 만 false 가 되어
 *    「합격인데 납품라벨을 영원히 못 뽑는」 영구 상태가 된다(`P-04-02` §5-6 이 「발행 취소 ⛔ 두지
 *    않는다」라 되돌릴 수도 없다). ⇒ 같은 `lineInspectionStatus()` 를 재사용한다.
 * ⚠ 라인별 판정은 **계약 필드가 아니라 롤업의 내부 중간값**이다 — `ShipmentRequestLine` 에는
 *   `shippingInspectionRequired`(boolean)뿐이다.
 * ⭐ 호출자(PR ④·⑦a)가 `inspection_type_code='OQC'` 로 좁혀 읽어 와도 `CONFIRMED`·최대 회차·대상
 *   판정은 **여기서 다시 판다** — 질의가 느슨해져도 롤업이 안 새게 하는 둘째 그물이다.
 */

export type ShippingInspectionStatusCode = 'NOT_REQUIRED' | 'PENDING' | 'PASSED' | 'REJECTED' | 'HELD';

/** 03 품질 `inspection_result` × `inspection_request` 한 줄. */
export interface OqcInspectionRow {
  inspectionRequestId: bigint | number | string;
  inspectionTypeCode: string;
  targetTypeCode: string;
  targetId: bigint | number;
  /** ⭐ `target_type_code` 와 **병존**한다 — 헤더 대상 의뢰도 어느 LOT 인지 적을 수 있다(R-5). */
  lotId: bigint | number | null;
  /** 결과의 상태. ⭐ `SKIPPED` 는 결과가 아니라 «생략된 의뢰» 한 건을 뜻한다 — `skippedOqcRows` 가 만든다(#119). */
  statusCode: string;
  inspectionRound: number;
  overallJudgmentCode: string | null;
}

export interface ShipmentInspectionLine {
  shipmentRequestId: bigint | number;
  shippingInspectionRequired: boolean;
  /** 이 라인이 집은 LOT 집합 — `picks[].lotId`. */
  lotIds: (bigint | number)[];
}

const OQC = 'OQC';
/** ⭐ 결과의 `status_code` 4값 중 확정된 것. DRAFT 를 세면 미확정 판정이 롤업에 샌다(I-21 R-3 형). */
const CONFIRMED = 'CONFIRMED';
/** 승인된 생략 실행이 닫은 의뢰(omf-all-around#119 · 장부 P-83) — 결과 없이 «합격»으로 센다(D5 「통과로 접는다」). */
const SKIPPED = 'SKIPPED';
const LOT = 'LOT';
const SHIPMENT_REQUEST = 'SHIPMENT_REQUEST';

const key = (value: bigint | number | string): string => String(value);

/**
 * 이 의뢰가 이 라인을 겨누는가. ⭐ 헤더 갈래에서 `lot_id` 를 **버리지 않는다**(R-5) — 버리면
 * 헤더 검사 하나가 그 작업지시의 **모든** 라인을 물들인다. `lot_id` 가 널일 때만 라인 전체가 대상이다.
 */
function targetsLine(row: OqcInspectionRow, line: ShipmentInspectionLine, lots: Set<string>): boolean {
  if (row.targetTypeCode === LOT) return lots.has(key(row.lotId ?? row.targetId));
  if (row.targetTypeCode !== SHIPMENT_REQUEST) return false;
  if (key(row.targetId) !== key(line.shipmentRequestId)) return false;
  return row.lotId === null || lots.has(key(row.lotId));
}

/**
 * 라인 하나의 검사 상태. 이 지시서의 결과가 있으면 그것만 본다 — `REJECTED` 하나라도 → `REJECTED` · `HELD` 하나라도 → `HELD` ·
 * 전건 `ACCEPTED` → `PASSED`. 없으면 생산 창고 OQC 를 보는데(사용자 결정 2026-12-16), 그쪽은 LOT 마다 판정이라 이 라인의
 * LOT 이 «모두» 합격이어야 `PASSED` 다. 둘 다 없으면 `PENDING`.
 * ⭐ 회차는 **그 의뢰의 CONFIRMED 최대 회차**만 센다 — 재검사가 뒤집은 판정을 구회차가 되살린다.
 */
export function lineInspectionStatus(line: ShipmentInspectionLine, rows: OqcInspectionRow[]): ShippingInspectionStatusCode {
  if (!line.shippingInspectionRequired) return 'NOT_REQUIRED';
  const lots = new Set(line.lotIds.map(key));
  const confirmed = rows.filter(
    (row) =>
      row.inspectionTypeCode === OQC &&
      (row.statusCode === CONFIRMED || row.statusCode === SKIPPED) &&
      targetsLine(row, line, lots),
  );
  const latest = new Map<string, number>();
  for (const row of confirmed) {
    const round = latest.get(key(row.inspectionRequestId));
    if (round === undefined || row.inspectionRound > round) latest.set(key(row.inspectionRequestId), row.inspectionRound);
  }
  const last = confirmed.filter((row) => row.inspectionRound === latest.get(key(row.inspectionRequestId)));
  const ofRequest = last.filter((row) => row.targetTypeCode === SHIPMENT_REQUEST);
  const counted = ofRequest.length > 0 ? ofRequest : last;
  if (counted.some((row) => row.overallJudgmentCode === 'REJECTED')) return 'REJECTED';
  if (counted.some((row) => row.overallJudgmentCode === 'HELD')) return 'HELD';
  if (ofRequest.length > 0) return 'PASSED';
  const accepted = new Set(counted.map((row) => key(row.lotId ?? row.targetId)));
  return lots.size > 0 && [...lots].every((lot) => accepted.has(lot)) ? 'PASSED' : 'PENDING';
}

/** 생략(SKIPPED)된 OQC 의뢰 한 줄 — `inspection_request` 의 칸만 읽는다. */
export interface SkippedOqcRequest {
  inspection_request_id: bigint;
  inspection_type_code: string;
  target_type_code: string;
  target_id: bigint;
  lot_id: bigint | null;
}

/**
 * 생략된 의뢰를 결과 모집단의 한 줄로 바꾼다(omf-all-around#119 · 장부 P-83). 생략은 결과를 남기지 않아 확정 결과만 보는
 * 롤업이 그 라인을 `PENDING` 에 묶어 출하가 영영 못 나간다 ⇒ 「합격 확정 한 건」으로 세운다.
 * ⚠ 실행은 확정 결과가 «없는» 의뢰만 닫는다 — 같은 의뢰에 확정 회차가 함께 있을 일이 없어 회차 0 이 판정을 가리지 않는다.
 */
export function skippedOqcRows(requests: SkippedOqcRequest[]): OqcInspectionRow[] {
  return requests.map((request) => ({
    inspectionRequestId: request.inspection_request_id,
    inspectionTypeCode: request.inspection_type_code,
    targetTypeCode: request.target_type_code,
    targetId: request.target_id,
    lotId: request.lot_id,
    statusCode: SKIPPED,
    inspectionRound: 0,
    overallJudgmentCode: 'ACCEPTED',
  }));
}

/** 계약 명시 — 롤업 우선순위는 「가장 나쁜 것이 이긴다」. 라인이 0건이면 `NOT_REQUIRED` 다. */
const PRIORITY: ShippingInspectionStatusCode[] = ['REJECTED', 'HELD', 'PENDING', 'PASSED', 'NOT_REQUIRED'];

export function shipmentInspectionStatus(
  lines: ShipmentInspectionLine[],
  rows: OqcInspectionRow[],
): ShippingInspectionStatusCode {
  const values = new Set(lines.map((line) => lineInspectionStatus(line, rows)));
  return PRIORITY.find((code) => values.has(code)) ?? 'NOT_REQUIRED';
}

/**
 * 배분 하나의 `oqcPassed` — 그 배분이 매달린 라인(`shipment_line → shipment_request_line`)의 검사
 * 상태를 **같은 함수**로 낸다(R-10).
 * ⚠ 「검사 대상이 아닌 배분은 `true`」는 계약이 명시한 것이다 — 「검사를 안 거쳤다」가 「발행하면
 *   안 된다」가 아니다(「알려둘 것」 ⓕ).
 */
export function oqcPassed(line: ShipmentInspectionLine, rows: OqcInspectionRow[]): boolean {
  if (!line.shippingInspectionRequired) return true;
  return lineInspectionStatus(line, rows) === 'PASSED';
}
