import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { Tx, WORK_ORDER_LOT_SOURCE, liveAllocatedQty } from '../../core/lot';
import { countedConsumption } from '../../core/lot/counted-consumption';
import { cancelUnjudgedLotOqcRequests } from '../../core/quality/lot-oqc-auto-request';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';

/** 정정본이 쓸 LOT 배분 한 줄. */
export interface PlannedAllocation {
  lotId: bigint;
  qty: Prisma.Decimal;
  uomId: bigint;
}

/** 정정본의 배분과, 지금 배분에서 바뀌는 LOT·그 차이(정정 뒤 − 지금). 재공 재고는 이 차이만큼 움직인다. */
export interface AllocationPlan {
  rows: PlannedAllocation[];
  changed: bigint[];
  deltas: { lotId: bigint; qty: Prisma.Decimal }[];
}

interface AllocationRow {
  lot_id: bigint;
  allocated_qty: Prisma.Decimal;
  uom_id: bigint;
}

/**
 * 정정본의 LOT 배분. 원본 배분 행은 고치지 않는다. 배분이 아예 없는 체인이면 아무것도 쓰지 않는다.
 * 양품이 그대로면(사유만·불량만 정정) 지금 배분을 그대로 옮긴다 — LOT 수량이 바뀌지 않는다.
 * 양품이 바뀌면 `correctedAllocationTotal` 을 원본이 배분한 LOT 에 같은 비율로 나눈다. 비율은 체인에서 배분 합이 0 보다 큰
 * 가장 가까운 실적의 것이다 — 0 으로 정정된 실적을 다시 정정해도 처음 비율이 살아 있게. 그런 실적이 없으면 지금 LOT 에 0 을 쓴다.
 * 체인에 배분이 하나도 없고 양품 0 이던 실적에 양품이 생기면 `chosenLotId`(그 W/O 의 슬롯)에 정정 양품 전량을 배분한다 — 그때만 받는다.
 * 양품이 있었는데 배분하지 않은 실적은 배분 없이 둔다.
 * `changed` 는 수량이 바뀌는 LOT — 지금 센 현재 배분과 비교한다.
 */
export async function planAllocations(
  tx: Tx,
  target: { productionResultId: bigint; workOrderId: bigint; uomId: bigint; keepsSourceLot: boolean },
  goodQty: { before: Prisma.Decimal; after: Prisma.Decimal },
  chosenLotId: bigint | undefined,
): Promise<AllocationPlan> {
  const chain = await allocationChain(tx, target.productionResultId);
  const current = chain.find((rows) => rows.length > 0);
  if (current === undefined) return firstAllocation(tx, target, goodQty, chosenLotId);
  if (chosenLotId !== undefined) {
    throw one(field('lotId', ERROR_CODE.INVALID, '이미 LOT 에 배분된 실적은 그 LOT 들에 같은 비율로 나눕니다 — LOT 을 고르지 않습니다.'));
  }
  if (goodQty.after.equals(goodQty.before)) {
    return { rows: current.map((row) => ({ lotId: row.lot_id, qty: row.allocated_qty, uomId: row.uom_id })), changed: [], deltas: [] };
  }
  const weighted = chain.find((rows) => rows.some((row) => row.allocated_qty.greaterThan(0)));
  const scale = await decimalScale(tx, current[0].uom_id);
  const rows: PlannedAllocation[] = weighted === undefined
    ? current.map((row) => ({ lotId: row.lot_id, qty: new Prisma.Decimal(0), uomId: row.uom_id }))
    : distributeByRatio(correctedAllocationTotal(goodQty.after), weighted.map((row) => row.allocated_qty), scale)
      .map((qty, index) => ({ lotId: weighted[index].lot_id, qty, uomId: weighted[index].uom_id }));
  // 지금 배분된 LOT 은 빠짐없이 행을 받는다 — 빠지면 그 LOT 의 현재 배분이 사라져 라벨 수량이 계획 수량으로 되돌아간다.
  for (const row of current) {
    if (!rows.some((planned) => planned.lotId === row.lot_id)) rows.push({ lotId: row.lot_id, qty: new Prisma.Decimal(0), uomId: row.uom_id });
  }
  const before = new Map(current.map((row) => [row.lot_id, row.allocated_qty]));
  const deltas = rows
    .map((row) => ({ lotId: row.lotId, qty: row.qty.minus(before.get(row.lotId) ?? 0) }))
    .filter((delta) => !delta.qty.isZero());
  return { rows, changed: deltas.map((delta) => delta.lotId), deltas };
}

/**
 * 배분이 없던 체인의 첫 배분 — 양품 0 이던 실적에 양품이 생길 때만 LOT 을 받는다. 그 LOT 은 이 W/O 의 폐번되지 않은 슬롯이어야 한다
 * (실적 등록과 같다). 원래 LOT 을 쓰는 재작업 W/O 는 배분할 슬롯이 없어 배분 없이 둔다.
 */
async function firstAllocation(
  tx: Tx,
  target: { workOrderId: bigint; uomId: bigint; keepsSourceLot: boolean },
  goodQty: { before: Prisma.Decimal; after: Prisma.Decimal },
  chosenLotId: bigint | undefined,
): Promise<AllocationPlan> {
  if (target.keepsSourceLot || !goodQty.before.isZero() || !goodQty.after.greaterThan(0)) {
    if (chosenLotId !== undefined) {
      throw one(field('lotId', ERROR_CODE.INVALID, 'LOT 은 양품이 없던 실적에 양품을 넣을 때만 고릅니다.'));
    }
    return { rows: [], changed: [], deltas: [] };
  }
  if (chosenLotId === undefined) {
    throw one(field('lotId', ERROR_CODE.REQUIRED,
      '양품이 없던 실적에 양품을 넣으려면 배분할 생산 LOT 을 골라야 합니다(예: 양품·불량 재판정으로 불량을 양품으로 돌릴 때).'));
  }
  const slot = await tx.lot.findFirst({
    where: { lot_id: chosenLotId, source_type_code: WORK_ORDER_LOT_SOURCE, source_id: target.workOrderId },
    select: { lifecycle_status_code: true },
  });
  if (slot === null) throw one(field('lotId', ERROR_CODE.INVALID, '이 MES W/O 의 선발행 LOT 이 아닙니다.'));
  if (slot.lifecycle_status_code === 'VOIDED') throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '폐번된 LOT 에는 배분할 수 없습니다.'));
  return { rows: [{ lotId: chosenLotId, qty: goodQty.after, uomId: target.uomId }], changed: [chosenLotId], deltas: [{ lotId: chosenLotId, qty: goodQty.after }] };
}

/**
 * 양품이 바뀐 정정의 LOT 배분 합 — 정정 양품 전부다. 원본이 양품 일부만 배분했어도 정정본은 전부를 배분한다.
 * ⚠ 이 규칙은 한 자리에서만 정한다 — 바꿀 때 여기만 고친다.
 */
function correctedAllocationTotal(correctedGoodQty: Prisma.Decimal): Prisma.Decimal {
  return correctedGoodQty;
}

/** 정정 대상에서 원본 쪽으로 — 각 실적의 배분 행(LOT id 순). */
async function allocationChain(tx: Tx, productionResultId: bigint): Promise<AllocationRow[][]> {
  const chain: AllocationRow[][] = [];
  let id: bigint | null = productionResultId;
  while (id !== null) {
    const row: { corrects_production_result_id: bigint | null; production_result_lot_allocation: AllocationRow[] } =
      await tx.production_result.findUniqueOrThrow({
        where: { production_result_id: id },
        select: {
          corrects_production_result_id: true,
          production_result_lot_allocation: { select: { lot_id: true, allocated_qty: true, uom_id: true }, orderBy: { lot_id: 'asc' } },
        },
      });
    chain.push(row.production_result_lot_allocation);
    id = row.corrects_production_result_id;
  }
  return chain;
}

async function decimalScale(tx: Tx, uomId: bigint): Promise<number> {
  const uom = await tx.uom.findUniqueOrThrow({ where: { uom_id: uomId }, select: { decimal_scale: true } });
  return uom.decimal_scale;
}

/**
 * `total` 을 `weights` 비율로 나눈다 — 단위(10^-scale) 아래를 버리고, 남은 단위는 버린 끝수가 큰 순(같으면 앞 순)으로 하나씩 준다(최대 잔여).
 * 합은 늘 `total` 이다 — `total` 자체가 단위의 배수가 아니면 남는 끝수를 첫 순위 몫에 붙인다.
 */
export function distributeByRatio(total: Prisma.Decimal, weights: readonly Prisma.Decimal[], scale: number): Prisma.Decimal[] {
  const sum = weights.reduce((acc, weight) => acc.plus(weight), new Prisma.Decimal(0));
  const unit = new Prisma.Decimal(10).pow(-scale);
  const exact = weights.map((weight) => total.times(weight).dividedBy(sum));
  const shares = exact.map((value) => value.dividedBy(unit).floor().times(unit));
  const order = exact.map((value, index) => ({ index, rest: value.minus(shares[index]) }))
    .sort((a, b) => b.rest.comparedTo(a.rest) || a.index - b.index)
    .map((entry) => entry.index);
  let rest = total.minus(shares.reduce((acc, share) => acc.plus(share), new Prisma.Decimal(0)));
  for (const index of order) {
    if (rest.lessThan(unit)) break;
    shares[index] = shares[index].plus(unit);
    rest = rest.minus(unit);
  }
  if (!rest.isZero()) shares[order[0]] = shares[order[0]].plus(rest);
  return shares;
}

/** 수량 정정을 막는 LOT 이력 — 앞선 것이 더 뒤 단계라 먼저 취소해야 한다. */
const HISTORY_LABELS = [
  ['shipped', '출하', '출하를'],
  ['split', '제품 분리', '제품 분리를'],
  ['received', '입고', '입고를'],
  ['consumed', '다음 공정 투입', '다음 공정 투입을'],
] as const;

type HistoryFlags = Record<(typeof HISTORY_LABELS)[number][0], boolean>;

/**
 * 수량이 바뀌는 LOT 에 이력이 있으면 400 — 정정하면 이미 일어난 일(입고·출하·제품 분리·다음 공정 투입)의 수량과 LOT 수량이
 * 어긋난다. 그 일을 먼저 취소하라고 안내한다. 사유만·불량만 바꾸는 정정은 LOT 수량이 그대로라 여기 오지 않는다.
 */
export async function assertNoLotHistory(tx: Tx, lotIds: readonly bigint[]): Promise<void> {
  if (lotIds.length === 0) return;
  const rows = await tx.$queryRaw<(HistoryFlags & { lot_id: bigint })[]>`
    SELECT l.lot_id,
           EXISTS (SELECT 1 FROM logistics.shipment_lot_allocation sa
                     JOIN logistics.shipment_line sl ON sl.shipment_line_id = sa.shipment_line_id
                     JOIN logistics.shipment s ON s.shipment_id = sl.shipment_id
                    WHERE sa.lot_id = l.lot_id AND s.status_code <> 'CANCELLED') AS shipped,
           EXISTS (SELECT 1 FROM trace.product_lot_split ps WHERE ps.parent_lot_id = l.lot_id) AS split,
           EXISTS (SELECT 1 FROM logistics.goods_receipt_line gl
                     JOIN logistics.goods_receipt g ON g.goods_receipt_id = gl.goods_receipt_id
                    WHERE gl.lot_id = l.lot_id AND g.status_code <> 'CANCELLED') AS received,
           EXISTS (SELECT 1 FROM production.material_consumption mc
                    WHERE mc.lot_id = l.lot_id AND mc.input_qty > 0
                      AND NOT EXISTS (SELECT 1 FROM production.material_consumption cx
                                       WHERE cx.corrects_consumption_id = mc.material_consumption_id)
                      AND ${countedConsumption('mc')}) AS consumed
      FROM trace.lot l
     WHERE l.lot_id = ANY(${[...lotIds]}::bigint[])
     ORDER BY l.lot_id`;
  for (const [key, label, object] of HISTORY_LABELS) {
    if (rows.some((row) => row[key])) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{
        scope: 'screen', code: ERROR_CODE.STATE_LOCKED,
        message: `이 LOT은 이미 ${label}되어 수량을 정정할 수 없습니다. ${object} 취소한 뒤 정정해 주세요.`,
      }]);
    }
  }
}

const OQC_REJECTED_MESSAGE =
  'OQC 불합격 LOT은 실적 수량을 고칠 수 없습니다. 재작업 뒤 다시 합격하거나 정상으로 처리된 다음 고쳐 주세요.';

/**
 * 마지막 OQC 판정이 불합격이고 아직 정상으로 돌아오지 않은 LOT 의 수량은 바꾸지 않는다 — 부적합·처분·재작업 W/O 가 그 수량으로 서 있다.
 * LOT 을 잠근 뒤에 부른다 — 판정 저장도 LOT 을 먼저 잠가, 동시에 들어온 불합격을 놓치지 않는다.
 */
export async function assertNotOqcRejected(tx: Tx, lotIds: readonly bigint[]): Promise<void> {
  const judgments = await lotOqcJudgments(tx, lotIds);
  const rejected = [...judgments].filter(([, last]) => last.judgmentCode === 'REJECTED').map(([lotId]) => lotId);
  if (rejected.length === 0) return;
  if ((await tx.lot.count({ where: { lot_id: { in: rejected }, status_code: { not: 'NORMAL' } } })) === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: OQC_REJECTED_MESSAGE }]);
}

/** 수량이 바뀌는 LOT 을 잠근다 — LOT 완료(`:complete`)가 같은 LOT 을 잠그고 배분을 센다. id 오름차순. */
export async function lockLots(tx: Tx, lotIds: readonly bigint[]): Promise<void> {
  if (lotIds.length === 0) return;
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ANY(${[...lotIds]}::bigint[]) ORDER BY lot_id FOR UPDATE`;
}

/**
 * 이미 완료된 LOT 의 재판정 — 정정 뒤 현재 배분으로 다시 본다. 미달·초과 판정 자체는 조회가 현재 배분으로 내므로 바로 바뀐다.
 * 완료를 푸는 것은 둘이다: 배분이 0 이 됐거나(그대로 두면 마감이 폐번해 「완료된 폐번 LOT」이 남는다), 미달이 됐는데 그 LOT 에
 * 미달 사유가 없을 때(`:complete` 는 미달이면 사유를 받는다) — POP 에서 다시 완료하며 사유를 고른다.
 */
export async function rejudgeCompletedLots(tx: Tx, lotIds: readonly bigint[], appUserId: number | undefined): Promise<void> {
  if (lotIds.length === 0) return;
  const completed = await tx.lot.findMany({
    where: { lot_id: { in: [...lotIds] }, completed_at: { not: null } },
    select: { lot_id: true, initial_qty: true, completion_variance_reason_code: true },
  });
  if (completed.length === 0) return;
  const live = await liveAllocatedQty(tx, completed.map((lot) => lot.lot_id));
  const qtyOf = (lotId: bigint) => live.get(lotId) ?? new Prisma.Decimal(0);
  // 미달 사유는 그 LOT 의 칸으로 본다 — W/O 칸은 다른 LOT 의 사유일 수 있다(결함 14).
  const reopen = completed.filter((lot) => {
    const qty = qtyOf(lot.lot_id);
    return qty.isZero() || (qty.lessThan(lot.initial_qty) && lot.completion_variance_reason_code === null);
  });
  // 정정으로 계획 수량을 채운 LOT 은 더는 미달이 아니다 — 사유를 지운다.
  const filled = completed.filter((lot) => lot.completion_variance_reason_code !== null && qtyOf(lot.lot_id).greaterThanOrEqualTo(lot.initial_qty));
  const data = { updated_by: appUserId ?? null, version_no: { increment: 1 } };
  if (reopen.length > 0) {
    await tx.lot.updateMany({
      where: { lot_id: { in: reopen.map((lot) => lot.lot_id) } },
      data: { ...data, completed_at: null, completion_variance_reason_code: null },
    });
    await cancelUnjudgedLotOqcRequests(tx, reopen.map((lot) => lot.lot_id), appUserId);
  }
  if (filled.length > 0) {
    await tx.lot.updateMany({ where: { lot_id: { in: filled.map((lot) => lot.lot_id) } }, data: { ...data, completion_variance_reason_code: null } });
  }
}
