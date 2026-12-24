import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { judgeCompletion, suggestVarianceReason } from './completion';

/**
 * 계약 `WorkOrderProgress`(required 3 · 칸 9) · `PreIssuedLotSummary`(required 3) 집계 —
 * 상세(PR ①)와 목록(PR ②)이 같은 함수를 쓴다. DB 를 모른다: 질의 서비스가 한 번의 집계로
 * 받아 온 합계를 넣는다(N+1 금지).
 */

/**
 * 정정된 원본은 합에서 뺀다 — 정정본은 «대체값»이고 잎(아무도 안 가리키는 행)만 센다
 * (I-7 §5-3 · A-21 2026-09-02 판정). 체인(정정의 정정)도 이 한 줄로 닫힌다.
 * ⛔ `status_code` 로는 여전히 안 거른다 — `PRODUCTION_RESULT_STATUS` 그룹이 폐기돼 거를 값이 없다.
 * ⭐ 누계를 내는 «네 자리»가 이 한 상수를 쓴다 — 정의가 갈리면 조회와 마감이 다른 값을 낸다.
 */
export const ACTIVE_RESULT_WHERE = {
  corrected_by_production_results: { none: {} },
} satisfies Prisma.production_resultWhereInput;

/**
 * 취소 행(사용자 결정 2026-12-21) — 다섯 수량이 모두 0 인 정정 행. 정정은 모두 0 을 거절하므로 취소(`:cancel`)로만 생긴다.
 * 잎이라 합에는 0 으로 들어가고, 취소한 실적은 다시 정정·취소하지 않는다.
 */
export const CANCELLED_RESULT_WHERE = {
  corrects_production_result_id: { not: null }, good_qty: 0, defect_qty: 0, hold_qty: 0, scrap_qty: 0, rework_qty: 0,
} satisfies Prisma.production_resultWhereInput;

type ResultRowQuantities = Pick<Prisma.production_resultGetPayload<object>,
  'corrects_production_result_id' | 'good_qty' | 'defect_qty' | 'hold_qty' | 'scrap_qty' | 'rework_qty'>;

export function isCancelledResult(row: ResultRowQuantities): boolean {
  return row.corrects_production_result_id !== null
    && [row.good_qty, row.defect_qty, row.hold_qty, row.scrap_qty, row.rework_qty].every((qty) => qty.isZero());
}

export const CANCELLED_RESULT_MESSAGE = '취소한 실적은 고칠 수 없습니다. 실적을 새로 입력해 주세요.';

/** `production_result` 다섯 칸의 합 — Prisma `_sum` 을 그대로 받는다. 행이 0건이면 널이다. */
export interface ResultSums {
  good_qty: Prisma.Decimal | null;
  defect_qty: Prisma.Decimal | null;
  hold_qty: Prisma.Decimal | null;
  scrap_qty: Prisma.Decimal | null;
  rework_qty: Prisma.Decimal | null;
}

export const NO_RESULTS: ResultSums = { good_qty: null, defect_qty: null, hold_qty: null, scrap_qty: null, rework_qty: null };

/**
 * 끝난 W/O — 계획 종료가 지났어도 지연이 아니다(사용자 결정 2026-12-17). 취소는 시각 칸이 없어 상태로 가른다.
 * ⭐ 단건·목록(`delayStatusOf`)과 요약 줄(`work-order-summary.ts`)이 이 한 목록을 쓴다.
 */
export const FINISHED_WORK_ORDER_STATUSES = ['COMPLETED', 'CLOSED', 'CANCELLED'];

export interface ProgressInput {
  orderQty: Prisma.Decimal;
  statusCode: string;
  plannedEndAt: Date | null;
  completedAt: Date | null;
  sums: ResultSums;
  /** 마감 허용 범위 % — `closeTolerancePctOf`. */
  tolerancePct: Prisma.Decimal;
  now: Date;
  /** 마감 사유 추천을 실을 때만 준다 — 단건 조회만 싣는다(목록은 W/O 마다 공장 시간대를 읽지 않는다). */
  reasonTimezone?: { timezone: string | null };
}

export type WorkOrderProgressView = ReturnType<typeof progressOf>;

export function progressOf(input: ProgressInput) {
  const { orderQty, sums } = input;
  const goodQty = qty(sums.good_qty);
  const judgment = judgeCompletion(goodQty, orderQty, input.tolerancePct);
  return omitEmpty({
    // 다섯 수량은 합이 없어도(실적 0건) 0 을 «값»으로 낸다 — 키를 생략하지 않는다.
    goodQty: goodQty.toNumber(),
    defectQty: qty(sums.defect_qty).toNumber(),
    holdQty: qty(sums.hold_qty).toNumber(),
    scrapQty: qty(sums.scrap_qty).toNumber(),
    reworkQty: qty(sums.rework_qty).toNumber(),
    // 분모 0 은 `work_order_order_qty_check` 로 실제론 없다 — 그래도 나눗셈을 지어내지 않는다.
    achievementRate: orderQty.isZero() ? undefined : goodQty.dividedBy(orderQty).toNumber(),
    varianceQty: orderQty.minus(goodQty).toNumber(),
    completionJudgmentCode: judgment,
    // ⛔ `UNDETERMINABLE` 을 `ON_TIME` 으로 접지 않는다 — 계약이 명시로 금했다.
    delayStatusCode: delayStatusOf(input),
    suggestedVarianceReasonCode: input.reasonTimezone === undefined
      ? undefined
      : suggestVarianceReason(judgment, input.plannedEndAt, input.now, input.reasonTimezone.timezone),
  });
}

function delayStatusOf(input: ProgressInput): 'ON_TIME' | 'DELAYED' | 'UNDETERMINABLE' {
  if (input.completedAt !== null || FINISHED_WORK_ORDER_STATUSES.includes(input.statusCode)) return 'ON_TIME';
  if (input.plannedEndAt === null) return 'UNDETERMINABLE';
  return input.plannedEndAt.getTime() < input.now.getTime() ? 'DELAYED' : 'ON_TIME';
}

const qty = (sum: Prisma.Decimal | null): Prisma.Decimal => sum ?? new Prisma.Decimal(0);

export type PreIssuedLotSummaryView = ReturnType<typeof preIssuedLotsOf>;

/**
 * 「실적이 붙은 슬롯」은 그 LOT 의 현재 배분(정정 반영)이 0 보다 큰가로 센다 —
 * 슬롯 자신의 상태 칸이 아니다. 셋 다 required 라 슬롯 0 이면 `{0, 0, 0}` 이다.
 */
export function preIssuedLotsOf(slotLotIds: bigint[], allocatedLotIds: bigint[]) {
  const allocated = new Set(allocatedLotIds.map(String));
  const withResultCount = slotLotIds.filter((lotId) => allocated.has(String(lotId))).length;
  return { slotCount: slotLotIds.length, withResultCount, withoutResultCount: slotLotIds.length - withResultCount };
}

/** 목록 벌크 판(PR ② · N+1 금지) — DB 는 서비스가 `GROUP BY` 로 이미 모았고, 행마다 «같은» 단건 함수를 부른다. */
export interface ProgressManyRow {
  workOrderId: bigint;
  orderQty: Prisma.Decimal;
  statusCode: string;
  plannedEndAt: Date | null;
  completedAt: Date | null;
}

export function progressOfMany(rows: ProgressManyRow[], sums: Map<bigint, ResultSums>, tolerancePcts: Map<bigint, Prisma.Decimal>, now: Date): Map<bigint, WorkOrderProgressView> {
  const out = new Map<bigint, WorkOrderProgressView>();
  for (const row of rows) {
    const { workOrderId, orderQty, statusCode, plannedEndAt, completedAt } = row;
    const tolerancePct = tolerancePcts.get(workOrderId) ?? new Prisma.Decimal(0);
    out.set(workOrderId, progressOf({ orderQty, statusCode, plannedEndAt, completedAt, sums: sums.get(workOrderId) ?? NO_RESULTS, tolerancePct, now }));
  }
  return out;
}

/** `GROUP BY source_id` 로 받은 슬롯 행을 W/O 별로 나눠 ①과 같은 정의(`preIssuedLotsOf`)로 센다. */
export function preIssuedLotsOfMany(slotRows: { workOrderId: bigint; lotId: bigint }[], allocatedLotIds: bigint[]): Map<bigint, PreIssuedLotSummaryView> {
  const bySource = new Map<bigint, bigint[]>();
  for (const row of slotRows) bySource.set(row.workOrderId, [...(bySource.get(row.workOrderId) ?? []), row.lotId]);
  return new Map([...bySource].map(([workOrderId, lotIds]) => [workOrderId, preIssuedLotsOf(lotIds, allocatedLotIds)]));
}
