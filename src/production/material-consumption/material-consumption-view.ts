import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { type FourMChangeRow, fourMChangeView } from '../../quality/inspection/four-m-change';

/**
 * 계약 `MaterialConsumption`(25칸 · required 12)로 옮기는 자리. 목록·단건이 **같은 매퍼**를
 * 쓴다 — 상세 전용 스키마가 계약에 없다(I-10 §5-2).
 *
 * ⛔ 값이 없는 칸은 **키를 생략**한다(`plan.md` §5 규칙 7 · `production-result-view.ts` 관행).
 * ⚠ `terminalId` 는 단말(POP·PDA)이 보낸 투입·취소 기록에만 있다(사용자 결정 2026-12-26) — 그 전 기록, 관리웹 투입,
 *    서버가 만든 투입(이관 자동 투입·자동 차감·백플러시)은 빠진다.
 * ⛔ 물리에만 있는 `idempotency_key`·감사칸·`version_no` 는 계약에 칸이 없어 내지 않는다.
 */
export type MaterialConsumptionRow = Prisma.material_consumptionGetPayload<object> & {
  /** 아래 넷은 조회가 `MATERIAL_CONSUMPTION_DISPLAY` 로 실을 때만 있다 — 등록·취소 응답에는 없다. */
  lot?: { lot_no: string; lot_four_m_change: FourMChangeRow | null } | null;
  item?: { item_code: string; item_name: string };
  uom_material_consumption_uom_idTouom?: { uom_code: string };
  worker?: { worker_no: string; worker_name: string } | null;
};

/**
 * 목록·단건이 같이 싣는 것 — 투입 LOT 의 4M 변경품(장부 P-86 · omf-all-around#63 2단계)과 화면 표시 칸(품목·LOT 번호·단위·작업자).
 * 표시 칸은 POP 작업 이력 「자재 투입」 탭이 줄마다 품목·LOT·작업자를 따로 묻지 않게 싣는다(사용자 결정 2026-12-09).
 */
export const MATERIAL_CONSUMPTION_DISPLAY = {
  lot: { select: { lot_no: true, lot_four_m_change: { select: { change_type_code: true, remarks: true } } } },
  item: { select: { item_code: true, item_name: true } },
  uom_material_consumption_uom_idTouom: { select: { uom_code: true } },
  worker: { select: { worker_no: true, worker_name: true } },
} satisfies Prisma.material_consumptionInclude;
export type MaterialConsumptionView = ReturnType<typeof materialConsumptionView>;

export function materialConsumptionView(row: MaterialConsumptionRow) {
  return omitEmpty({
    materialConsumptionId: Number(row.material_consumption_id),
    consumptionNo: row.consumption_no,
    workOrderId: Number(row.work_order_id),
    workSessionId: id(row.work_session_id),
    shopfloorReceiptLineId: id(row.shopfloor_receipt_line_id),
    bomComponentId: id(row.bom_component_id),
    itemId: Number(row.item_id),
    itemCode: row.item?.item_code,
    itemName: row.item?.item_name,
    lotId: Number(row.lot_id),
    lotNo: row.lot?.lot_no,
    // `x-no-code-key` — 값 목록이 없다. 저장된 문자를 그대로 낸다.
    consumptionTypeCode: row.consumption_type_code,
    correctsConsumptionId: id(row.corrects_consumption_id),
    replacedConsumptionId: id(row.replaced_consumption_id),
    changeReasonCode: row.change_reason_code ?? undefined,
    actualUseProcessId: id(row.actual_use_process_id),
    inputQty: Number(row.input_qty),
    // DEFAULT 0 을 올리는 오퍼레이션이 계약에 0건이라 오늘은 언제나 0 이다(I-10 §3-6).
    actualConsumedQty: Number(row.actual_consumed_qty),
    uomId: Number(row.uom_id),
    uomCode: row.uom_material_consumption_uom_idTouom?.uom_code,
    enteredQty: row.entered_qty === null ? undefined : Number(row.entered_qty),
    enteredUomId: id(row.entered_uom_id),
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    lateEntryReasonCode: row.late_entry_reason_code ?? undefined,
    // 관리자 반제품 투입 확인(피처 018 K-1)은 작업자가 없다 — 키는 남기고 null(계약 required · nullable).
    workerId: row.worker_id === null ? null : Number(row.worker_id),
    workerNo: row.worker?.worker_no,
    workerName: row.worker?.worker_name,
    terminalId: id(row.terminal_id),
    statusCode: row.status_code,
    remarks: row.remarks ?? undefined,
    // 투입 길(피처 018) — SCAN·LIST·ADMIN_CONFIRM. 018 전 기록·백플러시는 키가 없다.
    inputPathCode: row.input_path_code ?? undefined,
    fourMChange: fourMChangeView(row.lot?.lot_four_m_change),
  });
}

const id = (value: bigint | null): number | undefined => (value === null ? undefined : Number(value));
