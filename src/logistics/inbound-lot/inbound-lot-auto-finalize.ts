import { Prisma } from '@prisma/client';

import { plantPolicyRow } from '../../app/policy/plant-policy-text';
import { ContractException } from '../../common/errors';
import { addDays } from '../../core/calendar/working-day';
import { localDate } from '../../planning/production-plan/plan-window';
import type { InboundLotCustomsMissing } from './inbound-lot-customs';

/** 자동 최종 마감이 안 된 이유 — 표 `inbound_lot_auto_finalize_attempt.reason_codes`. */
export type InboundLotAutoFinalizeReason = 'CUSTOMS_NOT_FOUND' | 'CUSTOMS_MULTIPLE' | 'CUSTOMS_ERP_ERROR' | 'UNALLOCATED_REMAINS';

export interface InboundLotAutoFinalizeAttempt {
  resultCode: 'BLOCKED' | 'LOCKED' | 'ERROR';
  reasonCodes: InboundLotAutoFinalizeReason[];
  errorMessage: string | null;
}

/** 공장 정책 한 벌 — 끝난 날(현지) + `days` 일에 처리한다. `days` 0 = 끔. */
export interface InboundLotAutoFinalizeSetting {
  days: number;
  /** 이 날(현지) 전에 끝난 입하 LOT 은 자동으로 처리하지 않는다 — 켜기 전에 쌓인 것이 한꺼번에 ERP 로 가지 않게(사용자 결정 2026-12-29). */
  startsOn: string;
}

const CUSTOMS_REASON: Record<InboundLotCustomsMissing['result'], InboundLotAutoFinalizeReason> = {
  NOT_FOUND: 'CUSTOMS_NOT_FOUND', MULTIPLE: 'CUSTOMS_MULTIPLE', ERP_ERROR: 'CUSTOMS_ERP_ERROR',
};

/** 공장의 설정 — 정책이 없거나 0 이면 `null`(꺼짐). */
export async function inboundLotAutoFinalizeSetting(
  db: Pick<Prisma.TransactionClient, 'operation_policy'>, plantId: bigint, onDate: string,
): Promise<InboundLotAutoFinalizeSetting | null> {
  const policy = await plantPolicyRow(db, 'INBOUND_LOT_AUTO_FINALIZE_DAYS', plantId, onDate);
  const days = Math.floor(Number(policy?.value_numeric ?? 0));
  if (policy === undefined || days <= 0) return null;
  return { days, startsOn: policy.effective_from.toISOString().slice(0, 10) };
}

/** 자동 처리 날짜(공장 현지) — 설정 시작일 전에 끝났으면 `null`(사람이 최종 마감한다). */
export function inboundLotDueOn(finishedAt: Date, timezone: string, setting: InboundLotAutoFinalizeSetting): string | null {
  const finishedOn = localDate(finishedAt, timezone);
  return finishedOn < setting.startsOn ? null : addDays(finishedOn, setting.days);
}

/**
 * 마감 승인 대기가 된 시각 — 입하 마감 · IQC 확정 · 입고 · 처분 결정 · 불량창고에서 나간 재고(반품 · 폐기 · 재등록) 중 가장 늦은 것.
 * 저장하지 않고 구한다. 끝난 뒤 정상 재고를 출고해도 늦춰지지 않는다 — 불량창고에서 나간 것만 본다.
 */
export async function finishedAtOf(db: Pick<Prisma.TransactionClient, '$queryRaw'>, inboundLotIds: readonly bigint[]): Promise<Map<bigint, Date>> {
  if (inboundLotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ inbound_lot_id: bigint; finished_at: Date }[]>`
    SELECT il.inbound_lot_id,
           GREATEST(
             il.received_closed_at,
             (SELECT max(ir.confirmed_at) FROM quality.inspection_request ir
               WHERE ir.inbound_lot_id = il.inbound_lot_id AND ir.inspection_type_code = 'IQC'),
             (SELECT max(gr.updated_at) FROM trace.lot l
                JOIN logistics.goods_receipt_line grl ON grl.lot_id = l.lot_id
                JOIN logistics.goods_receipt gr ON gr.goods_receipt_id = grl.goods_receipt_id AND gr.status_code = 'POSTED'
               WHERE l.inbound_lot_id = il.inbound_lot_id),
             (SELECT max(d.created_at) FROM trace.lot l
                JOIN quality.nonconformance_lot nl ON nl.lot_id = l.lot_id
                JOIN quality.disposition_decision d ON d.nonconformance_id = nl.nonconformance_id
               WHERE l.inbound_lot_id = il.inbound_lot_id),
             (SELECT max(tl.created_at) FROM trace.lot l
                JOIN inventory.inventory_transaction_line tl ON tl.lot_id = l.lot_id
                JOIN mdm.warehouse w ON w.warehouse_id = tl.from_warehouse_id AND w.is_defect
               WHERE l.inbound_lot_id = il.inbound_lot_id),
             il.created_at
           ) AS finished_at
      FROM trace.inbound_lot il
     WHERE il.inbound_lot_id IN (${Prisma.join([...inboundLotIds])})`;
  return new Map(rows.map((row) => [row.inbound_lot_id, row.finished_at]));
}

/** 최종 마감하다 받은 예외 → 시도 결과. 사람이 볼 이유가 아니면 오류(문구 500자). */
export function attemptOfError(error: unknown): InboundLotAutoFinalizeAttempt {
  if (error instanceof ContractException) {
    const missing = (error.extra?.details as { customsMissing?: InboundLotCustomsMissing[] } | undefined)?.customsMissing ?? [];
    const reasonCodes = [...new Set(missing.map((line) => CUSTOMS_REASON[line.result]))];
    if (error.errors.some((item) => item.code === 'UNALLOCATED_REMAINS')) reasonCodes.push('UNALLOCATED_REMAINS');
    if (reasonCodes.length > 0) return { resultCode: 'BLOCKED', reasonCodes, errorMessage: null };
  }
  return { resultCode: 'ERROR', reasonCodes: [], errorMessage: messageOf(error).slice(0, 500) };
}

export function messageOf(error: unknown): string {
  if (error instanceof ContractException) return error.errors.map((item) => item.message).join(' ');
  return error instanceof Error ? error.message : String(error);
}
