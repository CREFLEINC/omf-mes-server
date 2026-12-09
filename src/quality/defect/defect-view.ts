import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { omitEmpty } from '../../common/http/omit-empty';

/** 목록·등록 응답이 LOT 번호·품목·공정명을 함께 싣는다 — 화면이 기록마다 LOT·공정을 다시 부르지 않게 한다. */
export const DEFECT_RECORD_INCLUDE = {
  lot: { select: { lot_no: true, item: { select: { item_id: true, item_code: true, item_name: true } } } },
  process_defect_record_occurrence_process_idToprocess: { select: { process_name: true } },
  process_defect_record_detection_process_idToprocess: { select: { process_name: true } },
} satisfies Prisma.defect_recordInclude;

/** 계약 `DefectRecord` 매퍼 — 물리 19칸 + LOT·품목·공정명. */
export type DefectRecordRow = Prisma.defect_recordGetPayload<{ include: typeof DEFECT_RECORD_INCLUDE }>;

export type DefectRecordView = ReturnType<typeof defectRecordView>;

export function defectRecordView(row: DefectRecordRow) {
  return omitEmpty({
    defectRecordId: Number(row.defect_record_id),
    productionResultId: row.production_result_id === null ? undefined : Number(row.production_result_id),
    inspectionResultId: row.inspection_result_id === null ? undefined : Number(row.inspection_result_id),
    // 물리 칸 이름은 `source_type_code` 다 — 계약 `x-source-column` 은 `source_code` 라 적었다
    // (§2-2 · 알려둘 것 ⓑ). 컬럼을 갈지 않고 여기서 매핑한다.
    sourceCode: row.source_type_code ?? undefined,
    // ⭐ required 인데 물리는 nullable — 클레임 원천은 W/O 가 없다(계약 `:workOrderId` 설명).
    // 계약 타입이 `[integer,null]` 이라 여기는 예외적으로 `null` 을 그대로 싣는다(키 생략이 아니다).
    workOrderId: row.work_order_id === null ? null : Number(row.work_order_id),
    lotId: row.lot_id === null ? undefined : Number(row.lot_id),
    lotNo: row.lot?.lot_no,
    itemId: row.lot === null ? undefined : Number(row.lot.item.item_id),
    itemCode: row.lot?.item.item_code,
    itemName: row.lot?.item.item_name,
    defectCodeId: Number(row.defect_code_id),
    responsibilityTypeCode: row.responsibility_type_code ?? undefined,
    responsibleDepartmentId: row.responsible_department_id === null ? undefined : Number(row.responsible_department_id),
    workerId: row.worker_id === null ? undefined : Number(row.worker_id),
    defectDescription: row.defect_description ?? undefined,
    defectQty: Number(row.defect_qty),
    uomId: Number(row.uom_id),
    occurrenceProcessId: Number(row.occurrence_process_id),
    occurrenceProcessName: row.process_defect_record_occurrence_process_idToprocess.process_name,
    detectionProcessId: Number(row.detection_process_id),
    detectionProcessName: row.process_defect_record_detection_process_idToprocess.process_name,
    equipmentId: row.equipment_id === null ? undefined : Number(row.equipment_id),
    moldId: row.mold_id === null ? undefined : Number(row.mold_id),
    occurredAt: row.occurred_at?.toISOString(),
    detectedAt: row.detected_at.toISOString(),
  });
}

/**
 * 목록·분포 공유 — 기간 갈래 C. 설명은 「기간 필수(공유계약 L-3)」인데 계약이 `required`도
 * 400도 선언하지 않았다. 거부→허용은 호환 완화라(§2 2단계 기준 2) 400 REQUIRED 로 잠근다.
 * // 결정 — 통보 074
 */
export function assertDetectedPeriodRequired(query: { detectedFrom?: string; detectedTo?: string }): void {
  if (query.detectedFrom !== undefined && query.detectedTo !== undefined) return;
  const missing = query.detectedFrom === undefined ? 'detectedFrom' : 'detectedTo';
  throw one(field(missing, ERROR_CODE.REQUIRED, '기간(detectedFrom·detectedTo)이 필요합니다.'));
}

/**
 * 집계·기간 목록은 «확정된» 검사 결과의 불량 기록만 센다(omf-all-around#122 · 장부 P-48). 작성중 회차에 임시 저장한
 * IQC 불합격 사유는 아직 판정이 아니다 — 확정이 갈아 끼우거나(불합격) 지운다(합격·보류).
 * 검사 결과에 붙지 않은 기록(PQC 자재 불량 등)은 그대로 센다.
 * ⛔ `NOT { inspection_result: … }` 로 쓰지 않는다 — 결과 칸이 null 인 행까지 빠질 수 있다.
 */
export const CONFIRMED_INSPECTION_ONLY: Prisma.defect_recordWhereInput = {
  OR: [{ inspection_result_id: null }, { inspection_result: { is: { status_code: 'CONFIRMED' } } }],
};

/**
 * 생산 실적의 유형별 내역(원천 FIELD)은 «정정되지 않은» 실적 것만 센다(장부 P-95). 정정은 새 행을 덧붙이고 내역을
 * 정정본에 다시 적으므로, 원본 것까지 세면 두 배가 된다. 다른 원천으로 실적에 단 기록은 정정과 무관한 사건이라 센다.
 * ⛔ `NOT { … }` 로 쓰지 않는다 — 원천·실적 칸이 null 인 행까지 빠질 수 있다. `CONFIRMED_INSPECTION_ONLY` 의 `OR` 과
 *    부딪히지 않게 `AND` 로 감싼다. 같은 조건의 SQL 판이 `dashboard-nonconformance.service.ts` 의 `LATEST_RESULT_RECORD` 다.
 */
export const LATEST_RESULT_ONLY: Prisma.defect_recordWhereInput = {
  AND: [
    {
      OR: [
        { source_type_code: null },
        { source_type_code: { not: 'FIELD' } },
        { production_result_id: null },
        { production_result: { is: { corrected_by_production_results: { none: {} } } } },
      ],
    },
  ],
};

/** 목록·분포 공유 — 품목은 LOT 으로만 닿는다(`defect_record` 에 품목 칸이 없다). LOT 이 없는 기록은 빠진다. */
export function itemWhere(itemId: number | undefined): Prisma.defect_recordWhereInput {
  return itemId === undefined ? {} : { lot: { item_id: itemId } };
}

/** ⛔ 끝 경계는 «미만»이다(반열림 · 공유계약 L-3-1) — `detected_at >= from AND detected_at < to`. */
export function detectedAtWhere(from: string, to: string): Prisma.defect_recordWhereInput {
  return { detected_at: { gte: new Date(from), lt: new Date(to) } };
}
