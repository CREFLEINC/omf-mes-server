import { Prisma } from '@prisma/client';

import { withinTolerance } from '../../../core/lot/consumption-reconcile';
import type { FinalCloseFacts } from '../final-close-load';
import type { IssuedLot } from '../issued-lots';
import { blockedLotReasons, inputUnconfirmed, remainingQty } from './close-adjustment-rules';

/** 투입 확인 제안의 사유 기본값(사용자 결정 2026-12-12 Q11). */
export const BATCH_CONFIRM_REASON = '최종 마감 일괄 확인';

/** 계약 `FinalCloseAdjustmentPlan` — 최종 마감 화면의 조정안. 저장하지 않는다. 수량은 LOT 재고 단위다. */
export interface AdjustmentPlan {
  fills: { itemId: number; lotId: number; lotNo: string; qty: number; availableQty: number; stockUnconfirmed: boolean }[];
  inputConfirms: { itemId: number; lotId: number; lotNo: string; reason: string }[];
  leftovers: { itemId: number; surplusQty: number; lotCount: number }[];
}

const ZERO = new Prisma.Decimal(0);
type Db = Pick<Prisma.TransactionClient, 'inventory_balance' | 'lot' | 'lot_hold'>;

/**
 * 조정안(사용자 결정 2026-12-12 Q11) — 대조 대상 W/O 의 최종 마감 전에만.
 * - 모자람이 허용을 넘는 품목: 이 W/O 로 출고된 같은 품목 LOT 중 가용 재고가 있는 것을 늦게 출고된 것부터 채움으로 나눠 제안한다.
 *   그래도 모자란 몫은 가장 늦게 출고된 LOT 의 「재고 미확인」 채움 한 줄(화면은 기본으로 고르지 않는다).
 * - 투입 확인 안 된 LOT: 투입 확인 — 채움을 제안한 LOT 은 채움이 투입 상태를 채우므로 뺀다(같이 보내면 409).
 * - 남음 품목: 자동으로 맞추지 않는다 — 남은 양과 남은 양이 있는 LOT 수만.
 */
export async function adjustmentPlan(db: Db, facts: FinalCloseFacts, finalized: boolean): Promise<AdjustmentPlan> {
  const plan: AdjustmentPlan = { fills: [], inputConfirms: [], leftovers: [] };
  if (!facts.reconcileTarget || finalized) return plan;
  const lots = facts.issuedLots.lots;
  const short = facts.reconcile.rows.filter((row) => row.judgement === 'SHORTAGE' && row.diffQty !== null && !withinTolerance(row));
  // 불량·보류·검사 대기 LOT 은 채움을 받지 않는다 — 제안하면 등록이 400 이다.
  const blocked = await blockedLotReasons(db, lots.filter((lot) => short.some((row) => row.itemId === lot.itemId)).map((lot) => lot.lotId));
  const candidates = (itemId: bigint) => lots.filter((lot) => lot.itemId === itemId && lot.lastIssuedAt !== null && !blocked.has(lot.lotId))
    .sort((a, b) => (b.lastIssuedAt as Date).getTime() - (a.lastIssuedAt as Date).getTime() || Number(b.lotId - a.lotId));
  const available = await availableByLot(db, short.flatMap((row) => candidates(row.itemId)));

  for (const row of short) {
    let need = (row.diffQty as Prisma.Decimal).negated();
    const sources = candidates(row.itemId);
    for (const lot of sources) {
      const stock = available.get(lot.lotId) ?? ZERO;
      const take = Prisma.Decimal.min(need, stock);
      if (take.lessThanOrEqualTo(0)) continue;
      plan.fills.push(fillLine(lot, take, stock, false));
      need = need.minus(take);
      if (need.lessThanOrEqualTo(0)) break;
    }
    if (need.greaterThan(0) && sources.length > 0) plan.fills.push(fillLine(sources[0], need, available.get(sources[0].lotId) ?? ZERO, true));
  }

  const filled = new Set(plan.fills.map((line) => line.lotId));
  plan.inputConfirms = lots
    .filter((lot) => inputUnconfirmed(lot.tally, facts.issuedLots) && !filled.has(Number(lot.lotId)))
    .map((lot) => ({ itemId: Number(lot.itemId), lotId: Number(lot.lotId), lotNo: lot.lotNo, reason: BATCH_CONFIRM_REASON }));
  plan.leftovers = facts.reconcile.rows
    .filter((row) => row.judgement === 'SURPLUS' && row.diffQty !== null)
    .map((row) => ({
      itemId: Number(row.itemId), surplusQty: (row.diffQty as Prisma.Decimal).toNumber(),
      lotCount: lots.filter((lot) => lot.itemId === row.itemId && remainingQty(lot.tally).greaterThan(0)).length,
    }));
  return plan;
}

function fillLine(lot: IssuedLot, qty: Prisma.Decimal, stock: Prisma.Decimal, stockUnconfirmed: boolean): AdjustmentPlan['fills'][number] {
  return { itemId: Number(lot.itemId), lotId: Number(lot.lotId), lotNo: lot.lotNo, qty: qty.toNumber(), availableQty: stock.toNumber(), stockUnconfirmed };
}

/** LOT 마다 가용 합 — 채움 차감(`fillStock`)과 같이 행마다 0 아래는 0 으로 세고, 그처럼 오는 중(이동 중) 행은 뺀다. */
async function availableByLot(db: Db, lots: readonly IssuedLot[]): Promise<Map<bigint, Prisma.Decimal>> {
  if (lots.length === 0) return new Map();
  const rows = await db.inventory_balance.findMany({
    where: { OR: lots.map((lot) => ({ item_id: lot.itemId, lot_id: lot.lotId })), inventory_status_code: { not: 'IN_TRANSIT' } },
    select: { lot_id: true, available_qty: true },
  });
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const row of rows) {
    if (row.lot_id === null) continue;
    sums.set(row.lot_id, (sums.get(row.lot_id) ?? ZERO).plus(Prisma.Decimal.max(0, new Prisma.Decimal(row.available_qty ?? 0))));
  }
  return sums;
}
