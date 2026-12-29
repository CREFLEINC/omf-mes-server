import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import {
  InboundLotAutoFinalizeAttempt, InboundLotAutoFinalizeReason, InboundLotAutoFinalizeSetting, finishedAtOf, inboundLotAutoFinalizeSetting, inboundLotDueOn,
} from './inbound-lot-auto-finalize';
import { isCustomsMissing } from './inbound-lot-customs';
import { unallocatedQtyByInboundLot } from './inbound-lot-return';

export type InboundLotAutoFinalizeStateCode = 'OFF' | 'BLOCKED' | 'ERROR' | 'SCHEDULED' | 'NEXT_RUN';

/** 계약 `InboundLotAutoFinalize`. */
export interface InboundLotAutoFinalizeView {
  stateCode: InboundLotAutoFinalizeStateCode;
  finishedAt: string;
  dueOn?: string;
  reasons: { reasonCode: InboundLotAutoFinalizeReason; qty?: number; uomCode?: string }[];
  lastAttempt?: { attemptedAt: string; resultCode: InboundLotAutoFinalizeAttempt['resultCode']; reasonCodes: InboundLotAutoFinalizeReason[]; errorMessage?: string };
}

/** 상태 — 꺼짐 → 막힘 → 오류 → 예정 → 다음 자정 순으로 첫 하나. 시작일 전에 끝난 것도 꺼짐이다(사람이 최종 마감한다). */
export function inboundLotAutoFinalizeStateOf(input: {
  dueOn: string | null; today: string; reasonCount: number; lastResult: InboundLotAutoFinalizeAttempt['resultCode'] | undefined;
}): InboundLotAutoFinalizeStateCode {
  if (input.dueOn === null) return 'OFF';
  if (input.reasonCount > 0) return 'BLOCKED';
  if (input.lastResult === 'ERROR') return 'ERROR';
  return input.dueOn > input.today ? 'SCHEDULED' : 'NEXT_RUN';
}

/**
 * 마감 승인 대기 입하 LOT 들의 자동 최종 마감 상태 — `ids` 는 `finalizable` 인 것만 준다.
 * P/O 없는 수량은 지금 값으로 센다. 통관번호는 ERP 에 물어야 알 수 있어 마지막 시도의 이유를 쓰고, 사람이 번호를 골라 빈 라인이
 * 없어지면 뺀다. 다시 끝나기 전(마감 취소 등)의 시도는 지난 일이라 보지 않는다.
 */
export async function inboundLotAutoFinalizeViews(
  db: Prisma.TransactionClient, ids: readonly bigint[], now: Date = new Date(),
): Promise<Map<bigint, InboundLotAutoFinalizeView>> {
  if (ids.length === 0) return new Map();
  const where = { inbound_lot_id: { in: [...ids] } };
  const [rows, finishedAts, unallocated, attempts] = await Promise.all([
    db.inbound_lot.findMany({
      where,
      select: {
        inbound_lot_id: true, plant_id: true, unallocated_confirmed_qty: true, plant: { select: { timezone_code: true } }, uom: { select: { uom_code: true } },
        inbound_receipt_line: { select: { inbound_receipt_po_allocation: { select: { purchase_order_line: { select: {
          erp_customs_clearance_no: true, purchase_order: { select: { erp_order_type_code: true, erp_purchase_order_no: true } },
        } } } } } },
      },
    }),
    finishedAtOf(db, ids),
    unallocatedQtyByInboundLot(db, where),
    db.inbound_lot_auto_finalize_attempt.findMany({ where }),
  ]);
  const settings = new Map<bigint, { today: string; setting: InboundLotAutoFinalizeSetting | null }>();
  for (const row of rows) {
    if (settings.has(row.plant_id)) continue;
    const today = localDate(now, row.plant.timezone_code);
    settings.set(row.plant_id, { today, setting: await inboundLotAutoFinalizeSetting(db, row.plant_id, today) });
  }
  return new Map(rows.map((row): [bigint, InboundLotAutoFinalizeView] => {
    const id = row.inbound_lot_id;
    const finishedAt = finishedAts.get(id) as Date;
    const { today, setting } = settings.get(row.plant_id) as { today: string; setting: InboundLotAutoFinalizeSetting | null };
    const dueOn = setting === null ? null : inboundLotDueOn(finishedAt, row.plant.timezone_code, setting);
    const attempt = attempts.find((item) => item.inbound_lot_id === id && item.attempted_at >= finishedAt);
    const reasonCodes = (attempt?.reason_codes ?? []) as InboundLotAutoFinalizeReason[];
    const customsMissing = row.inbound_receipt_line.inbound_receipt_po_allocation.some((allocation) => isCustomsMissing(allocation.purchase_order_line));
    const reasons: InboundLotAutoFinalizeView['reasons'] = customsMissing
      ? reasonCodes.filter((code) => code !== 'UNALLOCATED_REMAINS').map((reasonCode) => ({ reasonCode })) : [];
    const remains = unallocated.get(id);
    if (remains !== undefined && row.unallocated_confirmed_qty?.equals(remains) !== true) {
      reasons.push({ reasonCode: 'UNALLOCATED_REMAINS', qty: Number(remains), uomCode: row.uom.uom_code });
    }
    const resultCode = attempt?.result_code as InboundLotAutoFinalizeAttempt['resultCode'] | undefined;
    return [id, {
      stateCode: inboundLotAutoFinalizeStateOf({ dueOn, today, reasonCount: reasons.length, lastResult: resultCode }),
      finishedAt: finishedAt.toISOString(),
      ...(dueOn === null ? {} : { dueOn }),
      reasons,
      ...(attempt === undefined || resultCode === undefined ? {} : { lastAttempt: {
        attemptedAt: attempt.attempted_at.toISOString(), resultCode, reasonCodes, ...(attempt.error_message === null ? {} : { errorMessage: attempt.error_message }),
      } }),
    }];
  }));
}

/** 사람이 처리할 것 — 막혔거나(BLOCKED) 오류(ERROR)이거나 자동으로 처리하지 않는(OFF) 입하 LOT(사용자 결정 2026-12-29). 목록 조건 `needsCheck` 와 메뉴 배지가 같이 쓴다. */
export function needsCheckIds(db: Prisma.TransactionClient, finalizable: readonly bigint[]): Promise<bigint[]> {
  return idsInAutoFinalizeStates(db, finalizable, ['OFF', 'BLOCKED', 'ERROR']);
}

export async function idsInAutoFinalizeStates(
  db: Prisma.TransactionClient, finalizable: readonly bigint[], states: readonly InboundLotAutoFinalizeStateCode[],
): Promise<bigint[]> {
  return [...(await inboundLotAutoFinalizeViews(db, finalizable))].filter(([, view]) => states.includes(view.stateCode)).map(([id]) => id);
}
