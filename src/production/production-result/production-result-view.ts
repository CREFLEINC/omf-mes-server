import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { WorkOrderProgressView, isCancelledResult } from '../work-order/work-order-progress';
import { ReworkSplitView } from './rework-defect-split';
import { ResultDefectView } from './result-defect';
import { WorkerAllocationView } from './worker-allocation';

/**
 * 계약 `ProductionResult`(23칸 · required 14)로 옮기는 자리. 목록·단건이 **같은 매퍼**를
 * 쓴다 — 물리 칸 이름 그대로 camelCase 이고 대조표는 I-7.md §2-1 이다.
 *
 * ⛔ 값이 없는 칸은 **키를 생략**한다 — 널을 내리면 계약의 「선택 필드」와 뜻이 갈린다
 * (`plan.md` §5 규칙 7 · 형제 `work-order-view.ts` 관행).
 * ⭐ required 14 는 **값이 0 이어도 언제나 실린다** — 다섯 수량이 그 자리다.
 * ⛔ `correct_reason_code`(D2)는 계약 `ProductionResult` 에 칸이 «없어» 내지 않는다 —
 *    `:correct` 요청 본문에만 있는 값이다.
 * ⛔ `version_no` 도 계약에 칸이 없다(ETag 0건 · §1-1).
 */
export type ProductionResultRow = Prisma.production_resultGetPayload<object>;
export type ProductionResultView = ReturnType<typeof productionResultView>;
/** 이 실적이 나눈 불량 LOT — 원래 LOT 을 쓰는 재작업 실적에만 있고 그 밖에는 null 이다. */
export type SplitResultView = ProductionResultView & { reworkSplit: ReworkSplitView | null };
/** 등록·정정 201 — 이 실적까지 센 W/O 누계를 함께 싣는다. 목록·단건 조회에는 없다. */
export type RecordedResultView = SplitResultView & { workOrderProgress: WorkOrderProgressView };

/** 계약 `ProductionResultLotAllocation` — 이 실적 행이 쓴 LOT 배분(정정본이면 정정본의 행, 0 행 포함). */
export interface ResultLotAllocationView {
  lotId: number;
  lotNo: string;
  allocatedQty: number;
}

/**
 * `workerAllocations` 는 배분이 없어도 늘 싣는다(빈 배열) — 화면이 그때 실적의 `workerId` 로 센다.
 * `defects` 도 늘 싣는다 — 유형 없이 불량수량만 남은 실적이 있어 합이 `defectQty` 보다 작을 수 있다.
 * `lotAllocations` 도 늘 싣는다 — POP 정정 뒤 라벨 재출력이 수량이 바뀐 LOT 을 고른다.
 */
export function productionResultView(
  row: ProductionResultRow,
  workerAllocations: WorkerAllocationView[],
  defects: ResultDefectView[],
  lotAllocations: ResultLotAllocationView[],
) {
  return omitEmpty({
    productionResultId: Number(row.production_result_id),
    productionResultNo: row.production_result_no,
    workOrderId: Number(row.work_order_id),
    workSessionId: id(row.work_session_id),
    resultSequence: row.result_sequence,
    correctsProductionResultId: id(row.corrects_production_result_id),
    cancelled: isCancelledResult(row),
    goodQty: row.good_qty.toNumber(),
    defectQty: row.defect_qty.toNumber(),
    holdQty: row.hold_qty.toNumber(),
    scrapQty: row.scrap_qty.toNumber(),
    reworkQty: row.rework_qty.toNumber(),
    uomId: Number(row.uom_id),
    resultSourceCode: row.result_source_code,
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    lateEntryReasonCode: row.late_entry_reason_code ?? undefined,
    workerId: Number(row.worker_id),
    equipmentId: id(row.equipment_id),
    moldId: id(row.mold_id),
    // D1 뒤 이 칸은 대개 NULL 이다 — 계약이 선택이라 그때는 키가 없다(§9-3 ⓒ).
    shiftId: id(row.shift_id),
    terminalId: id(row.terminal_id),
    // `x-no-code-key` — 값 목록이 없다. 이 칸으로 «아무것도 거르지 않는다»(§2-3).
    statusCode: row.status_code,
    remarks: row.remarks ?? undefined,
    workerAllocations,
    defects,
    lotAllocations,
  });
}

/** 실적 행마다 그 행의 LOT 배분(LOT id 순). 배분이 없는 실적은 키가 없다. */
export async function loadLotAllocations(
  db: Pick<Prisma.TransactionClient, 'production_result_lot_allocation'>,
  productionResultIds: readonly bigint[],
): Promise<Map<bigint, ResultLotAllocationView[]>> {
  const rows = await db.production_result_lot_allocation.findMany({
    where: { production_result_id: { in: [...productionResultIds] } },
    orderBy: [{ production_result_id: 'asc' }, { lot_id: 'asc' }],
    select: { production_result_id: true, lot_id: true, allocated_qty: true, lot: { select: { lot_no: true } } },
  });
  const byResult = new Map<bigint, ResultLotAllocationView[]>();
  for (const row of rows) {
    const list = byResult.get(row.production_result_id) ?? [];
    list.push({ lotId: Number(row.lot_id), lotNo: row.lot.lot_no, allocatedQty: row.allocated_qty.toNumber() });
    byResult.set(row.production_result_id, list);
  }
  return byResult;
}

const id = (value: bigint | null): number | undefined => (value === null ? undefined : Number(value));
