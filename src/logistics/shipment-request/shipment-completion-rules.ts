import type { OqcLotStatus } from '../../quality/inspection/oqc-lot-result';

/**
 * 출하 완료를 막는 이유(피처 010 FR-016 · data-model 「출하 완료 가능」). 비면 완료 대기다.
 * ⭐ 확인 화면(`:lookup`)·목록 요약·`:complete` 관문이 이 함수 하나를 쓴다 — 갈리면 「완료 대기」로 보인 지시서가 409 가 된다.
 * `SALES_ORDER_LINE_CANCELLED` 는 「담당자에게 문의」 안내만 붙이고 푸는 경로는 두지 않는다(범위 밖 · FR-028b).
 */
export type CompletionBlockerCode =
  | 'PICKING_SHORT'
  | 'NOT_INSPECTED'
  | 'REJECTED'
  | 'HELD'
  | 'LOT_ON_HOLD'
  | 'SALES_ORDER_LINE_CANCELLED'
  | 'ALREADY_COMPLETED';

export interface CompletionBlocker {
  code: CompletionBlockerCode;
  lineNo?: number;
  lotNo?: string;
  /** 피킹 부족 줄의 출고 창고(피처 012 — 「피킹 부족: 라인 n(창고 …)」). 창고 없는 옛 줄은 없다. */
  warehouseName?: string;
}

export interface CompletionLineFacts {
  lineNo: number;
  warehouseName?: string;
  allocatedQty: number;
  pickedQty: number;
  salesOrderLineCancelled: boolean;
}

export interface CompletionLotFacts {
  lotNo: string;
  oqcLotStatus: OqcLotStatus | null;
  /** `isQualityBlocked` — 피킹 뒤 품질 보류·클레임이 걸린 LOT. */
  qualityBlocked: boolean;
}

/** 출하할 수 있는 LOT 품질 상태 — 옛 출하의 결정 10(「Release 만 낸다」)과 같은 값이다. */
export const SHIPPABLE_LOT_STATUS = 'NORMAL';

/**
 * 피킹 뒤 품질 보류·불량이 된 LOT 인가 — 열린 보류가 있거나 품질 상태가 정상이 아니다(사용자 결정 2026-12-14 Q1).
 * ⚠ `COMPLETION_READY_SQL` 이 같은 조건을 SQL 로 다시 적는다 — 고치면 둘을 함께 고친다.
 */
export function isQualityBlocked(lot: { statusCode: string; openHoldCount: number }): boolean {
  return lot.openHoldCount > 0 || lot.statusCode !== SHIPPABLE_LOT_STATUS;
}

const LOT_BLOCKERS: Partial<Record<OqcLotStatus, CompletionBlockerCode>> = {
  NOT_INSPECTED: 'NOT_INSPECTED',
  REJECTED: 'REJECTED',
  HELD: 'HELD',
};

/** `lots` 는 살아 있는(PICKED) 피킹 LOT 이다 — 교체된 LOT 은 막지 않는다. */
export function completionBlockers(input: {
  completed: boolean;
  lines: readonly CompletionLineFacts[];
  lots: readonly CompletionLotFacts[];
}): CompletionBlocker[] {
  if (input.completed) return [{ code: 'ALREADY_COMPLETED' }];
  const blockers: CompletionBlocker[] = [];
  for (const line of input.lines) {
    if (line.allocatedQty > 0 && line.pickedQty < line.allocatedQty) {
      blockers.push({ code: 'PICKING_SHORT', lineNo: line.lineNo, ...(line.warehouseName === undefined ? {} : { warehouseName: line.warehouseName }) });
    }
  }
  // 배정이 없는 지시서라도 낼 LOT 이 하나도 없으면 완료할 것이 없다.
  if (input.lots.length === 0 && blockers.length === 0) blockers.push({ code: 'PICKING_SHORT' });
  for (const lot of input.lots) {
    const code = lot.oqcLotStatus === null ? undefined : LOT_BLOCKERS[lot.oqcLotStatus];
    if (code !== undefined) blockers.push({ code, lotNo: lot.lotNo });
    // OQC 보류 판정(HELD)과 따로 낸다 — 이쪽은 품질팀 해제나 PDA [빼기]로만 풀린다.
    if (lot.qualityBlocked) blockers.push({ code: 'LOT_ON_HOLD', lotNo: lot.lotNo });
  }
  for (const line of input.lines) {
    if (line.salesOrderLineCancelled) blockers.push({ code: 'SALES_ORDER_LINE_CANCELLED', lineNo: line.lineNo });
  }
  return blockers;
}

/** 목록 행의 「막힘 n」 — 이유 코드별 수. */
export function blockerSummary(blockers: readonly CompletionBlocker[]): Partial<Record<CompletionBlockerCode, number>> {
  const summary: Partial<Record<CompletionBlockerCode, number>> = {};
  for (const blocker of blockers) summary[blocker.code] = (summary[blocker.code] ?? 0) + 1;
  return summary;
}
