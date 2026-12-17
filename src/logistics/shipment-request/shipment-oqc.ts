import { Prisma } from '@prisma/client';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';
import { OqcInspectionRow, ShipmentInspectionLine, oqcPassed, skippedOqcRows } from './shipment-inspection';
import { SHIPMENT_REQUEST_LINE } from './shipment-progress';

/**
 * **출하 라인별 `oqcPassed` 한 자리** — I-22 `shipment-allocation-query.service.ts` 에 있던 것을
 * 밖으로 뽑았다(I-23 PR ②b). 사용처가 **둘**이라 공용이다: 배분 목록(P-04-01·P-04-02)과 출하
 * 상세(`GET /logistics/shipments/{id}`). ⛔ 복제하면 **같은 배분의 `oqcPassed` 가 두 화면에서
 * 갈린다** — I-22 R-10 이 금한 자리다.
 *
 * ⭐⭐ **LOT 모집단은 «배분»이 아니라 «예약»이다**(`inventory_reservation` ×
 * `SHIPMENT_REQUEST_LINE`) — I-22 §5-2 정본이 `picks[].lotId` 라 못박았다. `shipment_lot_
 * allocation` 에서 세우면 라인이 피킹한 LOT 중 **이번 출하엔 배정되지 않은** LOT 의 불합격이
 * 안 보여, 검사 화면과 발행 대상 목록이 갈린다.
 * ⭐ 후보 «행»이 아니라 그 라인들의 예약 **전건**으로 센다 — 필터가 좁혀도
 * 같은 배분의 값이 필터에 따라 갈리면 안 된다.
 */

const OQC = 'OQC';
const LOT = 'LOT';
const SHIPMENT_REQUEST = 'SHIPMENT_REQUEST';

type OqcDb = Pick<Prisma.TransactionClient, 'inspection_result' | 'inspection_request' | '$queryRaw'>;

/** `shipment_request_line_id`(문자열) → 그 라인의 `oqcPassed`. */
export type OqcPassedByLine = Map<string, boolean>;

export async function oqcPassedByLine(
  prisma: OqcDb & Pick<Prisma.TransactionClient, 'shipment_request_line' | 'inventory_reservation'>,
  lineIds: bigint[],
): Promise<OqcPassedByLine> {
  const ids = [...new Set(lineIds.map(String))].map(BigInt);
  if (ids.length === 0) return new Map();
  const lines = await prisma.shipment_request_line.findMany({
    where: { shipment_request_line_id: { in: ids } },
    select: {
      shipment_request_line_id: true,
      shipment_request_id: true,
      shipping_inspection_required: true,
    },
  });
  const picks = await prisma.inventory_reservation.findMany({
    where: { source_document_type_code: SHIPMENT_REQUEST_LINE, source_document_id: { in: ids } },
    select: { source_document_id: true, lot_id: true, reserved_qty: true, released_qty: true },
  });
  const lotsByLine = new Map<string, Set<string>>();
  for (const row of picks) {
    // 교체하거나 뺀 LOT 의 예약(전량 해제)은 이 라인의 LOT 이 아니다.
    if (row.lot_id === null || row.reserved_qty.equals(row.released_qty)) continue;
    const key = String(row.source_document_id);
    const set = lotsByLine.get(key) ?? new Set<string>();
    set.add(String(row.lot_id));
    lotsByLine.set(key, set);
  }
  const inspections = await oqcResults(
    prisma,
    lines.map((line) => line.shipment_request_id),
    [...new Set(picks.flatMap((row) => (row.lot_id === null ? [] : [row.lot_id])))],
  );
  const result: OqcPassedByLine = new Map();
  for (const line of lines) {
    const key = String(line.shipment_request_line_id);
    const inspectionLine: ShipmentInspectionLine = {
      shipmentRequestId: line.shipment_request_id,
      shippingInspectionRequired: line.shipping_inspection_required,
      lotIds: [...(lotsByLine.get(key) ?? new Set<string>())].map((id) => BigInt(id)),
    };
    result.set(key, oqcPassed(inspectionLine, inspections));
  }
  return result;
}

/**
 * 첫 그물 — 이 지시서들의 OQC 결과와 생략, 그리고 LOT 마다 마지막 생산 창고 OQC 판정(나눈 LOT 이 이어받은 것 포함).
 * **둘째 그물은 `lineInspectionStatus()` 가 다시 판다.** 지시서 조회와 배분·출하 상세가 함께 쓴다.
 */
export async function oqcResults(prisma: OqcDb, shipmentRequestIds: bigint[], lotIds: bigint[]): Promise<OqcInspectionRow[]> {
  const target = {
    inspection_type_code: OQC, target_type_code: SHIPMENT_REQUEST, target_id: { in: shipmentRequestIds },
  } satisfies Prisma.inspection_requestWhereInput;
  const [rows, skipped, judgments] = await Promise.all([
    prisma.inspection_result.findMany({ where: { inspection_request: target }, include: { inspection_request: true } }),
    // 생략된 의뢰는 결과가 없다 — 따로 읽어 «합격»으로 더한다(omf-all-around#119 · 장부 P-83).
    prisma.inspection_request.findMany({ where: { ...target, status_code: 'SKIPPED' } }),
    lotOqcJudgments(prisma, lotIds),
  ]);
  return [
    ...rows.map((row) => ({
      inspectionRequestId: row.inspection_request_id,
      inspectionTypeCode: row.inspection_request.inspection_type_code,
      targetTypeCode: row.inspection_request.target_type_code,
      targetId: row.inspection_request.target_id,
      lotId: row.inspection_request.lot_id,
      statusCode: row.status_code,
      inspectionRound: row.inspection_round,
      overallJudgmentCode: row.overall_judgment_code,
    })),
    ...skippedOqcRows(skipped),
    ...[...judgments].map(([lotId, judgment]) => ({
      // LOT 마다 이미 마지막 판정 하나다 — 같은 의뢰를 이어받은 LOT 끼리 회차를 견주지 않게 LOT 을 열쇠로 쓴다.
      inspectionRequestId: `LOT:${String(lotId)}`,
      inspectionTypeCode: OQC, targetTypeCode: LOT, targetId: lotId, lotId, statusCode: 'CONFIRMED',
      inspectionRound: judgment.round, overallJudgmentCode: judgment.judgmentCode,
    })),
  ];
}
