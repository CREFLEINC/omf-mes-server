import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { LOT_OQC_REMOVAL_SELECT, lotOqcRemovalView } from './lot-oqc-removal-view';

/**
 * 목록 한 행에 필요한 의뢰 조인 4칸 + 파생(`lotNo`·`processId`·`processName`)을 한 쿼리로
 * 묶는다(N+1 금지 · §4-4). `select` 로 좁힌다 — 이 뷰가 안 쓰는 칸을 끌고 오지 않는다.
 * `processId` 두 갈래(§2-3): ⓑ W/O 축(`work_order.routing_operation.process_id` · 2단)을
 * 먼저 보고 비면 ⓐ 기준 축(3단)으로 떨어진다 — 계약 「2단」과 홉 수가 맞는 쪽이 ⓑ 다(미발행 · I-19 §9-2 후보 5).
 */
export const INSPECTION_RESULT_JOIN = {
  // 검사자 이름(omf-all-around#85 · 장부 P-76) — 목록이 행마다 작업자를 따로 읽지 않게 같은 쿼리로 묶는다.
  worker: { select: { worker_name: true } },
  // 그 결과에 붙은 불량 기록(불합격 사유 · 사용자 결정 2026-12-09) — IQC·출하 OQC 결과 화면이 저장한 사유를 다시 읽는다.
  defect_record: {
    orderBy: { defect_record_id: 'asc' },
    select: {
      defect_record_id: true, defect_code_id: true, defect_qty: true, defect_description: true,
      defect_code: { select: { defect_code: true, defect_name: true, name_ko: true, name_vi: true } },
    },
  },
  lot_oqc_removal: { select: LOT_OQC_REMOVAL_SELECT },
  inspection_request: {
    select: {
      inspection_request_no: true,
      inspection_type_code: true,
      item_id: true,
      lot_id: true,
      lot: { select: { lot_no: true } },
      inbound_lot: { select: { inbound_lot_no: true } },
      work_order: { select: { routing_operation: { select: { process: { select: { process_id: true, process_name: true } } } } } },
      inspection_plan_version: {
        select: { inspection_plan: { select: { process: { select: { process_id: true, process_name: true } } } } },
      },
      // 수동 등록(사용자 결정 2026-12-15) — LOT · 공정은 의뢰 행이 아니라 수동 표에 있다.
      inspection_request_manual: {
        select: { lot_id: true, lot: { select: { lot_no: true } }, process: { select: { process_id: true, process_name: true } } },
      },
    },
  },
} satisfies Prisma.inspection_resultInclude;

export type InspectionResultRow = Prisma.inspection_resultGetPayload<{ include: typeof INSPECTION_RESULT_JOIN }>;

export type InspectionResultView = ReturnType<typeof inspectionResultView>;

export function inspectionResultView(row: InspectionResultRow) {
  const request = row.inspection_request;
  const manual = request.inspection_request_manual;
  const process =
    manual?.process ?? request.work_order?.routing_operation.process ?? request.inspection_plan_version?.inspection_plan.process ?? null;
  const lotId = manual?.lot_id ?? request.lot_id;

  return omitEmpty({
    inspectionResultId: Number(row.inspection_result_id),
    inspectionResultNo: row.inspection_result_no,
    inspectionRequestId: Number(row.inspection_request_id),
    inspectionRequestNo: request.inspection_request_no,
    inspectionTypeCode: request.inspection_type_code,
    itemId: Number(request.item_id),
    lotId: lotId === null ? undefined : Number(lotId),
    inspectionRound: row.inspection_round,
    // 입하 LOT 검사 결과만 — 1 = 처음, 2 이상 = 재검사(확정 취소·재작업 재열기 뒤 · R-10). 옛 IQC·PQC·OQC 는 null(키는 싣는다).
    confirmCycle: row.confirm_cycle,
    inspectedQty: Number(row.inspected_qty),
    acceptedQty: Number(row.accepted_qty),
    rejectedQty: Number(row.rejected_qty),
    heldQty: Number(row.held_qty),
    uomId: Number(row.uom_id),
    // ⚠ 계약 required 인데 DRAFT + 판정 없음(M-e ⓒ)이면 오늘 언제나 빠진다 — 물리가 nullable
    // 로 풀렸다. 선례(`material-consumption-view.ts` `terminalId` · 문의 054)와 같은 모양으로
    // 키를 생략한다(값을 지어내면 F-6 위반). 설계 미정 — 문의 085(054 와 같은 자리 · 묶어 답).
    overallJudgmentCode: row.overall_judgment_code ?? undefined,
    inspectorId: Number(row.inspector_id),
    inspectorName: row.worker.worker_name,
    inspectedAt: row.inspected_at.toISOString(),
    confirmedAt: row.confirmed_at?.toISOString(),
    terminalId: row.terminal_id === null ? undefined : Number(row.terminal_id),
    statusCode: row.status_code,
    previousResultId: row.previous_result_id === null ? undefined : Number(row.previous_result_id),
    reinspectionReasonCode: row.reinspection_reason_code ?? undefined,
    remarks: row.remarks ?? undefined,
    defects: row.defect_record.map((defect) => omitEmpty({
      defectRecordId: Number(defect.defect_record_id),
      defectCodeId: Number(defect.defect_code_id),
      defectCode: defect.defect_code.defect_code,
      defectName: defect.defect_code.defect_name,
      nameKo: defect.defect_code.name_ko ?? undefined,
      nameVi: defect.defect_code.name_vi ?? undefined,
      defectQty: Number(defect.defect_qty),
      defectDescription: defect.defect_description ?? undefined,
    })),
    ...lotOqcRemovalView(row.lot_oqc_removal),
    versionNo: row.version_no,
    // ⭐ 계약 `[type,null]` 파생 3칸 — §5-7 기본(값 없으면 키 생략, 널 금지)을 따른다. 같은
    // 슬라이스의 `inspection-request-view.ts` 도 같은 선택 — 저장소 선례가 갈린 자리(#294 M-1)다.
    lotNo: (manual?.lot ?? request.lot)?.lot_no ?? undefined,
    // 입하 LOT 검사(대상이 입하 LOT 이라 `lotNo` 가 없다)의 W-03-05 「LOT 번호」 자리(G2 L4).
    inboundLotNo: request.inbound_lot?.inbound_lot_no ?? undefined,
    processId: process === null ? undefined : Number(process.process_id),
    processName: process?.process_name ?? undefined,
  });
}
