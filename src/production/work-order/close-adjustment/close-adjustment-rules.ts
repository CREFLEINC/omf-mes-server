import { Prisma } from '@prisma/client';

/**
 * 최종 마감 소모 조정(피처 020 state-model §3·§4) — LOT 하나의 셈과 등록 판정. DB 를 읽지 않는다.
 * W/O 출고 LOT 조회(`issued-lots.ts`)·등록(`close-adjustment.service.ts`)·최종 마감 대조가 같은 셈을 쓴다.
 */

export const ADJUSTMENT_KIND = {
  FIELD_RETURN: 'FIELD_RETURN',
  SCRAP: 'SCRAP',
  FILL: 'FILL',
  INPUT_CONFIRM: 'INPUT_CONFIRM',
  /** 남은 생산 LOT 되돌림 — 재공에서 바로 투입받고 쓰지 않은 반제품을 재고로 되돌린다(사용자 결정 2026-12-09). */
  PRODUCTION_LOT_RETURN: 'PRODUCTION_LOT_RETURN',
  /** W/O 자재 넘김 — 라인에 남은 자재 LOT 을 같은 라인의 다음 W/O 로 넘긴다(사용자 결정 2026-12-10). 재고는 움직이지 않는다. */
  TRANSFER: 'TRANSFER',
} as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KIND)[keyof typeof ADJUSTMENT_KIND];

/** 투입 상태 — 스캔(LIVE 투입) · 관리자 투입 확인 · 채움 · 없음. 앞의 것이 이긴다. */
export type InputState = 'SCANNED' | 'CONFIRMED' | 'FILLED' | 'NONE';

/** W/O · 자재 LOT 하나의 재료(재고 단위, 취소 안 된 것). */
export interface LotTally {
  issued: Prisma.Decimal;
  fieldReturn: Prisma.Decimal;
  warehouseReturn: Prisma.Decimal;
  /** 창고 반납 가운데 투입 스캔이 봉지를 맞바꾸며 서버가 넣은 양 — 현장 반납을 받은 것이 아니라 짝을 지우지 않는다. 없으면 0. */
  autoReturned?: Prisma.Decimal;
  /** 남은 생산 LOT 되돌림 — 재고가 실제로 돌아간 양이라 현장·창고 반납과 겹치지 않는다. */
  stockReturn: Prisma.Decimal;
  scrapped: Prisma.Decimal;
  filled: Prisma.Decimal;
  scanned: boolean;
  confirmed: boolean;
  /** 다른 W/O 에서 넘겨받은 양 — 출고처럼 이 W/O 가 가진 양에 든다. */
  transferredIn: Prisma.Decimal;
  /** 다른 W/O 로 넘긴 양 — 반납·폐기와 겹치지 않는다(넘긴 뒤의 반납은 받은 W/O 에 귀속된다). */
  transferredOut: Prisma.Decimal;
  /** POP 퍼지(사용자 결정 2026-12-11) — 사출기에서 빼내 버린 양. 폐기처럼 남은 양에서 빠진다. 없으면 0. */
  purged?: Prisma.Decimal;
  /** 투입 전에 찾은 불량 가운데 아직 라인에 남은 양(omf-all-around#540) — 가진 양에는 들지만 쓸 수 없다. 없으면 0. */
  openDefect?: Prisma.Decimal;
}

export const ZERO = new Prisma.Decimal(0);
export const nonNegative = (value: Prisma.Decimal) => (value.isNegative() ? ZERO : value);

/**
 * 반영 반납 = max(현장 반납, 창고 반납 귀속) + 남은 생산 LOT 되돌림 — 같은 반납을 현장·창고가 함께 등록해도 한 번만 뺀다(FR-003 · SC-004).
 * 되돌림과 자동 반납(`autoReturned`)은 그 자체가 재고 이동이라 겹칠 짝이 없다.
 */
export function reflectedReturn(lot: LotTally): Prisma.Decimal {
  return Prisma.Decimal.max(lot.fieldReturn, receivedReturn(lot)).plus(lot.autoReturned ?? ZERO).plus(lot.stockReturn);
}

/** 창고가 사람에게서 받은 반납 — 현장 반납과 짝이 되는 양이다. */
const receivedReturn = (lot: LotTally) => lot.warehouseReturn.minus(lot.autoReturned ?? ZERO);

/**
 * 현장 반납했지만 창고가 아직 받지 않은 양 — 있으면 최종 마감을 막는다(사용자 결정 2026-12-20). ERP 소모는 창고가 받은 반납만 빼고
 * 최종 마감 때 한 번 보내며, 그 뒤에 받은 반납은 귀속이 없어 고치지 못한다.
 */
export function returnNotReceived(lot: LotTally): Prisma.Decimal {
  return nonNegative(lot.fieldReturn.minus(receivedReturn(lot)));
}

/** 이 W/O 가 가진 양 = 출고 + 받은 넘김 − 보낸 넘김. 반납·폐기 상한(I-1)의 기준이다. */
export function heldQty(lot: LotTally): Prisma.Decimal {
  return lot.issued.plus(lot.transferredIn).minus(lot.transferredOut);
}

/** 남은 양 = 가진 양 − 반영 반납 − 폐기 − 퍼지(0 아래는 0). 채움은 넣지 않는다 — 채움은 쓴 것이다. */
export function remainingQty(lot: LotTally): Prisma.Decimal {
  return nonNegative(heldQty(lot).minus(reflectedReturn(lot)).minus(lot.scrapped).minus(lot.purged ?? ZERO));
}

/**
 * 쓸 수 있는 양 = 남은 양 − 투입 전에 찾아 아직 라인에 둔 불량(omf-all-around#540). 투입 · 이관 · 부족 계산이 본다.
 * 반납 · 폐기 · 최종 마감 대조는 `remainingQty` 다 — 불량도 라인에 있는 동안은 처리해야 할 실물이다.
 */
export function usableQty(lot: LotTally): Prisma.Decimal {
  return nonNegative(remainingQty(lot).minus(lot.openDefect ?? ZERO));
}

/**
 * 남은 생산 LOT 되돌림 상한 = 재공에서 바로 투입받은 양 + 받은 넘김 − 이미 되돌린 양, 남은 양을 넘지 않는다(사용자 결정 2026-12-21).
 * 넘겨받은 반제품도 재공으로 되돌린다 — 넘김을 받은 W/O 에서 남아도 창고로 보내지 않는다. 보낸 넘김·폐기는 남은 양이 덜어 낸다.
 */
export function lotReturnableQty(inProcessInput: Prisma.Decimal, lot: LotTally): Prisma.Decimal {
  return Prisma.Decimal.min(nonNegative(inProcessInput.plus(lot.transferredIn).minus(lot.stockReturn)), remainingQty(lot));
}

export function inputStateOf(lot: LotTally): InputState {
  if (lot.scanned) return 'SCANNED';
  if (lot.confirmed) return 'CONFIRMED';
  return lot.filled.greaterThan(0) ? 'FILLED' : 'NONE';
}

/** 투입 확인 대상(FR-022b) — 스캔 사용 공정 ∧ 대조 대상 W/O ∧ 남은 양 > 0. */
export function inputRequired(lot: LotTally, scope: { inputScan: boolean; reconcileTarget: boolean }): boolean {
  return scope.inputScan && scope.reconcileTarget && remainingQty(lot).greaterThan(0);
}

/** 투입 확인 안 됨 — 대상인데 스캔·확인·채움이 없다(최종 마감을 막는다 · I-10). */
export function inputUnconfirmed(lot: LotTally, scope: { inputScan: boolean; reconcileTarget: boolean }): boolean {
  return inputRequired(lot, scope) && inputStateOf(lot) === 'NONE';
}

/**
 * 더 등록할 수 있는 양(I-1 — LOT 마다 max(현장, 창고) + 폐기 + 퍼지 ≤ 출고).
 * 현장 반납은 창고 반납과 겹치는 것을 max 가 흡수하므로 「출고 − 폐기 − 퍼지 − 자동 반납 − 현장 반납」, 폐기는 남은 양이다.
 */
export function availableQty(lot: LotTally, kind: 'FIELD_RETURN' | 'SCRAP'): Prisma.Decimal {
  const discarded = lot.scrapped.plus(lot.purged ?? ZERO);
  if (reflectedReturn(lot).plus(discarded).greaterThan(heldQty(lot))) return ZERO;
  return kind === 'SCRAP' ? remainingQty(lot) : nonNegative(heldQty(lot).minus(discarded).minus(lot.autoReturned ?? ZERO).minus(lot.fieldReturn));
}

/**
 * 등록 본문 형식 — 종류별 수량·사유. 오류 칸 이름과 문구, 없으면 `null`.
 * 폐기 사유 코드는 폐기에만 적는다. POP 단말 폐기는 사유 코드가 필수이고, 웹은 자유 입력 사유와 사유 코드 중 하나면 된다(사용자 결정 2026-12-12).
 */
export function shapeError(
  kind: AdjustmentKind, qty: number | undefined | null, reason: string | undefined | null, reasonCode?: string | null, terminal = false,
): { field: 'qty' | 'reason' | 'reasonCode'; message: string } | null {
  if (kind !== ADJUSTMENT_KIND.INPUT_CONFIRM && !(typeof qty === 'number' && qty > 0)) return { field: 'qty', message: '수량은 0 보다 커야 합니다.' };
  const hasCode = (reasonCode ?? '') !== '';
  if (hasCode && kind !== ADJUSTMENT_KIND.SCRAP) return { field: 'reasonCode', message: ADJUSTMENT_MESSAGES.REASON_CODE_SCRAP_ONLY };
  if (kind === ADJUSTMENT_KIND.SCRAP && terminal && !hasCode) return { field: 'reasonCode', message: ADJUSTMENT_MESSAGES.REASON_CODE_REQUIRED };
  const hasReason = (reason ?? '').trim() !== '' || (kind === ADJUSTMENT_KIND.SCRAP && hasCode);
  if ((kind === ADJUSTMENT_KIND.SCRAP || kind === ADJUSTMENT_KIND.INPUT_CONFIRM) && !hasReason) {
    return { field: 'reason', message: '사유를 입력하세요' };
  }
  return null;
}

/**
 * 현장 반납·폐기를 더하면 I-1 을 넘는가 — 넘으면 더 등록할 수 있는 양.
 * `reserved` = 그 양 가운데 되돌림으로만 처리하는 몫(재공에서 바로 투입받은 생산 LOT 의 남은 되돌림 · omf-all-around#513).
 */
export function exceeds(lot: LotTally, kind: 'FIELD_RETURN' | 'SCRAP', qty: Prisma.Decimal, reserved: Prisma.Decimal = ZERO): Prisma.Decimal | null {
  const available = nonNegative(availableQty(lot, kind).minus(reserved));
  return qty.greaterThan(available) ? available : null;
}

/**
 * 이관·채움에 쓸 수 없는 LOT 과 그 까닭 — 풀리지 않은 보류(`HELD`)가 LOT 판정보다 먼저다. 정상 LOT 은 빠진다(사용자 결정 2026-12-21).
 * 불량·검사 대기 자재가 다음 W/O 로 가거나 채움으로 소모되면 계보에 쓰면 안 되는 자재를 쓴 것으로 남는다.
 */
export async function blockedLotReasons(db: Pick<Prisma.TransactionClient, 'lot' | 'lot_hold'>, lotIds: readonly bigint[]): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const lots = await db.lot.findMany({ where: { lot_id: { in: [...lotIds] }, status_code: { not: 'NORMAL' } }, select: { lot_id: true, status_code: true } });
  const holds = await db.lot_hold.findMany({ where: { lot_id: { in: [...lotIds] }, released_at: null }, select: { lot_id: true } });
  const blocked = new Map(lots.map((lot) => [lot.lot_id, lot.status_code]));
  for (const hold of holds) blocked.set(hold.lot_id, 'HELD');
  return blocked;
}

export const ADJUSTMENT_MESSAGES = {
  NOT_MATERIAL_LOT: '자재 LOT 이 아닙니다',
  NOT_FILLABLE_LOT: '채움은 자재 LOT 과 생산 LOT 만 받습니다',
  NOT_ISSUED: '이 W/O 로 출고된 자재 LOT 이 아닙니다',
  IN_PROCESS_ONLY: '재공에서 바로 투입받은 반제품입니다 — 남은 양은 되돌림이나 이관으로 처리하세요',
  exceeded: (available: string) => `이 W/O 로 나간 양보다 많이 반납·폐기할 수 없습니다 (가능 ${available})`,
  ALREADY_CONFIRMED: '이미 투입 스캔·투입 확인·채움된 LOT 입니다',
  INPUT_SCAN_OFF: '이 공정은 자재 투입 스캔을 쓰지 않아 투입 확인이 필요 없습니다',
  TERMINAL_KIND: '현장 POP 은 현장 반납 · 이관 · 폐기 · 반제품 되돌림만 등록할 수 있습니다',
  NOT_OWN: '이 단말이 등록한 기록만 취소할 수 있습니다',
  REASON_CODE_SCRAP_ONLY: '폐기 사유 코드는 폐기에만 적습니다',
  REASON_CODE_REQUIRED: '폐기 사유를 고르세요',
  ALREADY_CANCELLED: '이미 취소된 기록입니다',
  NOT_SHORT: '이 품목은 모자라지 않습니다',
  fillExceeded: (available: string) => `모자란 양보다 많이 채울 수 없습니다 (가능 ${available})`,
  FILL_BLOCKED: '불량·보류·검사 대기 중인 LOT 으로는 채울 수 없습니다. 정상 LOT 을 고르세요.',
  STOCK_UNCONFIRMED: '실제 재고가 확인되지 않습니다. 그래도 등록하시겠습니까?',
  NOT_PRODUCTION_LOT: '생산 LOT 이 아닙니다 — 남은 생산 LOT 되돌림은 W/O 가 만든 생산 LOT 만 받습니다',
  NOT_IN_PROCESS_INPUT: '이 W/O 가 재공에서 바로 투입받거나 이관으로 받은 LOT 이 아닙니다',
  returnExceeded: (available: string) => `남은 반제품보다 많이 되돌릴 수 없습니다 (가능 ${available})`,
  NO_FG_LOCATION: '이 LOT 을 만든 W/O 에 생산품 입고 위치가 없습니다 — 도착지를 재공으로 골라 주세요',
  returnNotInProcess: (left: string) => `재공에 남은 수량(${left})이 되돌린 양보다 적어 취소할 수 없습니다 — 재공을 떠난 재고를 재공으로 옮긴 뒤 취소해 주세요`,
} as const;
