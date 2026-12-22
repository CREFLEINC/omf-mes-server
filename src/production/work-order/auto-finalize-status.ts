import { Prisma } from '@prisma/client';

import { ReconcileBlocker } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { AutoFinalizeAttemptResult, AutoFinalizeReasonCode } from './auto-finalize-attempt';
import { autoFinalizeDays, autoFinalizeOn } from './auto-finalize-date';
import { FinalCloseFacts } from './final-close-load';

type Db = Pick<Prisma.TransactionClient, 'operation_policy' | 'work_session' | 'work_order_auto_finalize_attempt' | 'item' | 'uom' | 'work_order'>;

export type AutoFinalizeStateCode = 'OFF' | 'BLOCKED' | 'ERROR' | 'SCHEDULED' | 'NEXT_RUN';

export interface AutoFinalizeReasonView {
  reasonCode: AutoFinalizeReasonCode;
  items?: { itemId: number; itemCode: string; itemName: string; qty?: number; uomCode: string }[];
  lotNos?: string[];
  qty?: number;
  uomCode?: string;
  terminalCodes?: string[];
}

export interface AutoFinalizeAttemptView {
  attemptedAt: string;
  resultCode: AutoFinalizeAttemptResult;
  reasonCodes: AutoFinalizeReasonCode[];
  errorMessage?: string;
}

export interface AutoFinalizeView {
  stateCode: AutoFinalizeStateCode;
  dueOn?: string;
  reasons: AutoFinalizeReasonView[];
  lastAttempt?: AutoFinalizeAttemptView;
}

/** 상태 — 꺼짐 → 막힘 → 오류 → 예정 → 다음 자정 순으로 첫 하나(계약 `WorkOrderAutoFinalize.stateCode`). */
export function autoFinalizeStateOf(input: {
  days: number; dueOn: string | null; today: string; reasonCount: number; lastResult: AutoFinalizeAttemptResult | null;
}): AutoFinalizeStateCode {
  if (input.days <= 0) return 'OFF';
  if (input.reasonCount > 0) return 'BLOCKED';
  if (input.lastResult === 'ERROR') return 'ERROR';
  return input.dueOn !== null && input.dueOn > input.today ? 'SCHEDULED' : 'NEXT_RUN';
}

/** 화면이 이유를 읽을 이름표 — 품목 코드·이름과 단위 코드. */
export interface ReasonLabels {
  item: (itemId: bigint) => { itemCode: string; itemName: string };
  itemUomCode: (itemId: bigint) => string;
  workOrderUomCode: string;
}

const MISMATCH_REASONS = [
  ['SURPLUS', 'CONSUMPTION_SURPLUS'], ['SHORTAGE', 'CONSUMPTION_SHORTAGE'], ['UOM_UNCONVERTIBLE', 'UOM_UNCONVERTIBLE'],
] as const;

/** 막힘 → 화면 이유(막힘 순서 · 자재 불일치는 남음 → 모자람 → 환산 불가로 나눔) + 열린 세션(맨 뒤). 수량은 양수다. */
export function reasonViewsOf(blockers: readonly ReconcileBlocker[], terminalCodes: readonly string[], labels: ReasonLabels): AutoFinalizeReasonView[] {
  const views = blockers.flatMap((blocker): AutoFinalizeReasonView[] => {
    switch (blocker.code) {
      case 'ISSUE_CANCEL_PENDING':
      case 'INPUT_UNCONFIRMED':
      case 'RETURN_NOT_RECEIVED':
        return [{ reasonCode: blocker.code, lotNos: blocker.lotNos }];
      case 'CONSUMPTION_MISMATCH':
        return MISMATCH_REASONS.flatMap(([judgement, reasonCode]) => {
          const items = blocker.items.filter((item) => item.judgement === judgement);
          return items.length === 0 ? [] : [{ reasonCode, items: items.map((item) => ({
            itemId: Number(item.itemId), ...labels.item(item.itemId),
            ...(item.diffQty === null ? {} : { qty: item.diffQty.abs().toNumber() }), uomCode: labels.itemUomCode(item.itemId),
          })) }];
        });
      case 'WIP_INPUT_SHORTAGE':
        return [{ reasonCode: blocker.code, ...(blocker.unconvertible ? {} : { qty: blocker.shortageQty.toNumber() }), uomCode: labels.workOrderUomCode }];
    }
  });
  return terminalCodes.length === 0 ? views : [...views, { reasonCode: 'OPEN_SESSION', terminalCodes: [...terminalCodes] }];
}

export function attemptView(row: { attempted_at: Date; result_code: string; reason_codes: string[]; error_message: string | null }): AutoFinalizeAttemptView {
  return {
    attemptedAt: row.attempted_at.toISOString(), resultCode: row.result_code as AutoFinalizeAttemptResult,
    reasonCodes: row.reason_codes as AutoFinalizeReasonCode[], ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
  };
}

/** 최종 마감 대기 W/O 들(대조 사실을 이미 센 것)의 자동 최종 마감 상태 — 질의는 W/O 수와 무관하게 몇 번이다. */
export async function autoFinalizeViews(db: Db, facts: readonly FinalCloseFacts[], now: Date): Promise<Map<bigint, AutoFinalizeView>> {
  const ids = facts.map((fact) => fact.workOrderId);
  if (ids.length === 0) return new Map();
  const itemIds = [...new Set(facts.flatMap((fact) => fact.reconcile.blockers.flatMap((b) => (b.code === 'CONSUMPTION_MISMATCH' ? b.items.map((i) => i.itemId) : []))))];
  const [sessions, attempts, items, workOrders] = await Promise.all([
    db.work_session.findMany({
      where: { work_order_id: { in: ids }, ended_at: null }, orderBy: [{ started_at: 'asc' }, { work_session_id: 'asc' }],
      select: { work_order_id: true, terminal: { select: { terminal_code: true } } },
    }),
    db.work_order_auto_finalize_attempt.findMany({ where: { work_order_id: { in: ids } } }),
    db.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, item_code: true, item_name: true, base_uom_id: true } }),
    db.work_order.findMany({ where: { work_order_id: { in: ids } }, select: { work_order_id: true, uom_id: true } }),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  const woUom = new Map(workOrders.map((row) => [row.work_order_id, row.uom_id]));
  // 품목 단위는 최종 마감 미리보기와 같다 — 출고 LOT 단위 → 재고 단위 → 기본 단위.
  const itemUom = (fact: FinalCloseFacts, itemId: bigint) =>
    fact.issuedLots.lots.find((lot) => lot.itemId === itemId)?.uomId ?? fact.table.stockUomOf.get(itemId) ?? itemOf.get(itemId)?.base_uom_id ?? null;
  const uomIds = new Set<bigint>(workOrders.map((row) => row.uom_id));
  for (const fact of facts) for (const itemId of itemIds) { const uom = itemUom(fact, itemId); if (uom !== null) uomIds.add(uom); }
  const uomCode = new Map((await db.uom.findMany({ where: { uom_id: { in: [...uomIds] } }, select: { uom_id: true, uom_code: true } }))
    .map((uom) => [uom.uom_id, uom.uom_code]));
  const codeOf = (uom: bigint | null | undefined) => (uom === null || uom === undefined ? '' : uomCode.get(uom) ?? '');

  const daysOf = new Map<string, number>();
  const views = new Map<bigint, AutoFinalizeView>();
  for (const fact of facts) {
    const today = localDate(now, fact.timezone);
    const key = `${String(fact.plantId)}|${today}`;
    if (!daysOf.has(key)) daysOf.set(key, await autoFinalizeDays(db, fact.plantId, today));
    const days = daysOf.get(key) as number;
    const dueOn = autoFinalizeOn(fact.closedAt ?? fact.cancelledAt, fact.timezone, days);
    const attempt = attempts.find((row) => row.work_order_id === fact.workOrderId);
    const terminals = sessions.filter((row) => row.work_order_id === fact.workOrderId).map((row) => row.terminal.terminal_code);
    const reasons = reasonViewsOf(fact.reconcile.blockers, terminals, {
      item: (itemId) => ({ itemCode: itemOf.get(itemId)?.item_code ?? '', itemName: itemOf.get(itemId)?.item_name ?? '' }),
      itemUomCode: (itemId) => codeOf(itemUom(fact, itemId)),
      workOrderUomCode: codeOf(woUom.get(fact.workOrderId)),
    });
    views.set(fact.workOrderId, {
      stateCode: autoFinalizeStateOf({ days, dueOn, today, reasonCount: reasons.length, lastResult: (attempt?.result_code ?? null) as AutoFinalizeAttemptResult | null }),
      ...(dueOn === null ? {} : { dueOn }),
      reasons,
      ...(attempt === undefined ? {} : { lastAttempt: attemptView(attempt) }),
    });
  }
  return views;
}
