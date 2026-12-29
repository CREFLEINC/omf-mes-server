import { Prisma } from '@prisma/client';

import { LOT_JUDGED_QUALITIES } from '../picking/picking-generation';
import { preInputDefects } from './pre-input-defect';
import { RegrindCover, regrindCover, takeRegrind } from './regrind-cover';
import { type StockShare, itemLevelShares } from './stock-cover';

/**
 * 출고 예정 재고(피처 003 · research R-3·R-4). 표를 두지 않고 활성 요청 줄에서 계산한다 — 별도 표는
 * 요청·피킹·출고·취소 경로마다 증감을 맞춰야 하고 어긋나면 「미출고 합 = 예정」(SC-003)이 깨진다.
 *
 * 줄의 예정 = `requested_qty − 그 줄을 가리키는 취소 안 된 피킹 줄의 picked_qty 합 − 받은 넘김으로 채워진 양`. 집은 양은 이미 잔액의
 * `available_qty` 에서 빠지므로(피킹이 `picked_qty` 를 올리고 출고가 `on_hand` 를 내린다) 빼야 이중 차감이 없다.
 * 받은 넘김(W/O 자재 넘김 · 사용자 결정 2026-12-10)은 다른 W/O 가 라인에 남긴 자재라 창고에서 더 나갈 것이 없다.
 * 받을 이관 예정(C안 · 같은 날 결정)도 같다 — 바로 앞 W/O 가 남길 양이라 아직 실제 이관으로 바뀌지 않은 만큼 뺀다.
 * 출발 창고가 없는 요청(이 기능 전 · 생산 창고 없는 공장)과 닫힌 요청(W/O 취소·마감)은 넣지 않는다.
 */

export const ACTIVE_REQUEST_STATUSES = ['WAITING', 'REGISTERED'];
const PICKING_CANCELLED = 'CANCELLED';
const TRANSFER = 'TRANSFER';
const PLAN_LIVE = 'PLANNED';
const ZERO = new Prisma.Decimal(0);

export interface PlannedLine {
  warehouseId: bigint;
  itemId: bigint;
  requestId: bigint;
  requestLineId: bigint;
  issueWorkDate: Date | null;
  plannedQty: Prisma.Decimal;
}

export interface LineShortage {
  requestLineId: bigint;
  requestId: bigint;
  shortageQty: Prisma.Decimal;
}

export interface DynamicShortage {
  warehouseId: bigint;
  itemId: bigint;
  availableQty: Prisma.Decimal;
  plannedQty: Prisma.Decimal;
  shortageQty: Prisma.Decimal;
  lines: LineShortage[];
}

/** (창고, 품목) 열쇠 — Map 이 bigint 쌍을 값으로 비교하지 못한다. */
export const pairKey = (warehouseId: bigint, itemId: bigint): string => `${warehouseId}:${itemId}`;

/** 한 줄의 예정. 더 집었으면(초과 피킹) 0 이다 — 음수로 다른 줄의 예정을 깎지 않는다. */
export function openQty(requested: Prisma.Decimal, picked: Prisma.Decimal): Prisma.Decimal {
  return Prisma.Decimal.max(requested.minus(picked), ZERO);
}

/** (W/O, 품목, 단위) 열쇠 — 넘김 수량은 LOT 재고 단위라 요청 줄 단위와 같을 때만 견준다(배포가 요청 줄을 재고 단위로 만든다). */
export const transferKey = (workOrderId: bigint, itemId: bigint, uomId: bigint | null): string => `${workOrderId}:${itemId}:${uomId}`;

type TransferDb = Pick<Prisma.TransactionClient, 'defect_record' | 'work_order_close_adjustment' | 'material_issue_request_line' | 'work_order_transfer_plan'>;

/** W/O 가 품목마다 넘겨받은 양(취소 안 된 넘김 합) — 열쇠는 `transferKey`. */
export async function receivedTransferQty(db: Pick<TransferDb, 'work_order_close_adjustment'>, workOrderIds: readonly bigint[]): Promise<Map<string, Prisma.Decimal>> {
  const ids = [...new Set(workOrderIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.work_order_close_adjustment.groupBy({
    by: ['to_work_order_id', 'item_id', 'uom_id'],
    // 투입 스캔의 자동 교환은 받은 만큼 내줬다 — 출고 요청의 남은 양을 채우지 않는다.
    where: { kind_code: TRANSFER, cancelled_at: null, auto_consumption_id: null, to_work_order_id: { in: ids } },
    _sum: { qty: true },
  });
  return new Map(rows.map((row) => [transferKey(row.to_work_order_id as bigint, row.item_id, row.uom_id), row._sum.qty ?? ZERO]));
}

/**
 * 받은 넘김 가운데 아직 그 W/O 에 있는 몫 — 다른 W/O 의 투입 스캔이 그 봉지를 가져가면(자동 교환) 맞바꿔 받지 못한 만큼 뺀다.
 * 빼지 않으면 라인에 없는 자재가 출고 요청을 채운 것으로 남아 창고가 그만큼 덜 내보낸다.
 * 받은 LOT 의 투입 전 불량도 쓸 수 없어 뺀다(omf-all-around#540) — 나중에 반납 · 폐기해도 모자란 것은 같아 등록한 불량 전부다.
 */
export async function keptTransferQty(db: Pick<TransferDb, 'defect_record' | 'work_order_close_adjustment'>, workOrderIds: readonly bigint[]): Promise<Map<string, Prisma.Decimal>> {
  const received = await receivedTransferQty(db, workOrderIds);
  if (received.size === 0) return received;
  const ids = [...new Set(workOrderIds)];
  const moves = await db.work_order_close_adjustment.findMany({
    where: { kind_code: TRANSFER, cancelled_at: null, OR: [{ to_work_order_id: { in: ids } }, { work_order_id: { in: ids }, auto_consumption_id: { not: null } }] },
    select: { work_order_id: true, to_work_order_id: true, item_id: true, uom_id: true, lot_id: true, qty: true, auto_consumption_id: true },
  });
  const defects = await preInputDefects(db, ids);
  const sum = (rows: typeof moves) => rows.reduce((total, row) => total.plus(row.qty ?? ZERO), ZERO);
  for (const [key, qty] of received) {
    const into = moves.filter((row) => row.to_work_order_id !== null && transferKey(row.to_work_order_id, row.item_id, row.uom_id) === key);
    const taken = moves.filter((row) => row.auto_consumption_id !== null && transferKey(row.work_order_id, row.item_id, row.uom_id) === key);
    const handed = new Set(into.filter((row) => row.auto_consumption_id === null).map((row) => row.lot_id));
    const unpaid = sum(taken).minus(sum(into.filter((row) => row.auto_consumption_id !== null)));
    const swapped = Prisma.Decimal.max(Prisma.Decimal.min(sum(taken.filter((row) => handed.has(row.lot_id))), unpaid), ZERO);
    const bad = [...handed].reduce((total, lotId) => total.plus(Prisma.Decimal.min(
      sum(into.filter((row) => row.lot_id === lotId && row.auto_consumption_id === null)),
      defects.filter((row) => row.lotId === lotId && transferKey(row.workOrderId, row.itemId, row.uomId) === key).reduce((all, row) => all.plus(row.qty), ZERO),
    )), ZERO);
    const lost = swapped.plus(bad);
    if (lost.gt(0)) received.set(key, Prisma.Decimal.max(qty.minus(lost), ZERO));
  }
  return received;
}

/**
 * W/O 가 품목마다 받을 이관 예정 가운데 아직 실제 이관으로 바뀌지 않은 양 — 살아 있는 예정마다 「예정 − 같은 두 W/O · 품목의
 * 실제 이관(취소 안 된 것)」, 0 아래는 0. 실제 이관은 `receivedTransferQty` 가 따로 세므로 둘을 더해도 겹치지 않는다. 열쇠는 `transferKey`.
 */
export async function plannedTransferQty(
  db: Pick<TransferDb, 'work_order_close_adjustment' | 'work_order_transfer_plan'>, workOrderIds: readonly bigint[],
): Promise<Map<string, Prisma.Decimal>> {
  const ids = [...new Set(workOrderIds)];
  if (ids.length === 0) return new Map();
  const plans = await db.work_order_transfer_plan.findMany({
    where: { to_work_order_id: { in: ids }, status_code: PLAN_LIVE },
    select: { from_work_order_id: true, to_work_order_id: true, item_id: true, uom_id: true, planned_qty: true },
  });
  if (plans.length === 0) return new Map();
  const done = await db.work_order_close_adjustment.groupBy({
    by: ['work_order_id', 'to_work_order_id', 'item_id'],
    where: {
      kind_code: TRANSFER, cancelled_at: null, auto_consumption_id: null,
      work_order_id: { in: plans.map((plan) => plan.from_work_order_id) }, to_work_order_id: { in: plans.map((plan) => plan.to_work_order_id) },
    },
    _sum: { qty: true },
  });
  const sent = new Map(done.map((row) => [`${row.work_order_id}:${row.to_work_order_id}:${row.item_id}`, row._sum.qty ?? ZERO]));
  const result = new Map<string, Prisma.Decimal>();
  for (const plan of plans) {
    const rest = plan.planned_qty.minus(sent.get(`${plan.from_work_order_id}:${plan.to_work_order_id}:${plan.item_id}`) ?? ZERO);
    if (rest.lte(0)) continue;
    const key = transferKey(plan.to_work_order_id, plan.item_id, plan.uom_id);
    result.set(key, (result.get(key) ?? ZERO).plus(rest));
  }
  return result;
}

/**
 * 요청 줄마다 받은 넘김·받을 예정으로 채워진 양 — W/O 가 그 품목으로 넘겨받은 양과 받을 이관 예정 몫을 그 W/O 의 활성 요청 줄에 줄 id 순으로, 줄마다
 * 「아직 집지 않은 양」까지 나눈다. 이미 집었거나 출고한 양은 건드리지 않는다(넘치는 넘김은 초과로 남는다).
 * `ignorePlans` 는 실제로 받은 넘김만 센다 — 앞 W/O 가 남길 양을 스스로 세는 자재 준비가 두 번 빼지 않게.
 * ⭐ 부르는 쪽의 범위(창고·품목)와 상관없이 그 W/O 의 활성 줄 전부로 나눈다 — 어디서 불러도 같은 줄이 같은 몫을 받는다.
 */
export async function transferCoverage(
  db: TransferDb, workOrderIds: readonly bigint[], options: { ignorePlans?: boolean } = {},
): Promise<Map<bigint, Prisma.Decimal>> {
  const [left, planned] = await Promise.all([
    keptTransferQty(db, workOrderIds), options.ignorePlans === true ? new Map<string, Prisma.Decimal>() : plannedTransferQty(db, workOrderIds),
  ]);
  for (const [key, qty] of planned) left.set(key, (left.get(key) ?? ZERO).plus(qty));
  const covered = new Map<bigint, Prisma.Decimal>();
  if (left.size === 0) return covered;
  const receivers = [...new Set([...left.keys()].map((key) => BigInt(key.split(':')[0])))];
  const lines = await db.material_issue_request_line.findMany({
    where: { material_issue_request: { work_order_id: { in: receivers }, status_code: { in: ACTIVE_REQUEST_STATUSES }, closed_at: null } },
    orderBy: { material_issue_request_line_id: 'asc' },
    select: {
      material_issue_request_line_id: true, item_id: true, uom_id: true, requested_qty: true,
      material_issue_request: { select: { work_order_id: true } },
      picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { picked_qty: true } },
    },
  });
  for (const line of lines) {
    const key = transferKey(line.material_issue_request.work_order_id as bigint, line.item_id, line.uom_id);
    const rest = left.get(key);
    if (rest === undefined || rest.lte(0)) continue;
    const take = Prisma.Decimal.min(rest, openQty(line.requested_qty, line.picking_line.reduce((sum, pick) => sum.plus(pick.picked_qty), ZERO)));
    if (take.lte(0)) continue;
    covered.set(line.material_issue_request_line_id, take);
    left.set(key, rest.minus(take));
  }
  return covered;
}

/**
 * 예정이 가용을 넘은 양(`excess`)을 출고 작업일이 늦은 줄부터 나눈다(FR-018) — 늦은 요청일수록 보충할 시간이
 * 있다. 같은 날이면 나중에 만든 줄부터. 줄마다 그 줄의 예정을 넘지 않는다.
 */
export function distributeShortage(excess: Prisma.Decimal, lines: readonly PlannedLine[]): LineShortage[] {
  const ordered = [...lines].sort(
    (a, b) =>
      (b.issueWorkDate?.getTime() ?? 0) - (a.issueWorkDate?.getTime() ?? 0) ||
      (a.requestLineId < b.requestLineId ? 1 : a.requestLineId > b.requestLineId ? -1 : 0),
  );
  const result: LineShortage[] = [];
  let left = excess;
  for (const line of ordered) {
    if (left.lte(0)) break;
    const take = Prisma.Decimal.min(left, line.plannedQty);
    if (take.lte(0)) continue;
    result.push({ requestLineId: line.requestLineId, requestId: line.requestId, shortageQty: take });
    left = left.minus(take);
  }
  return result;
}

/**
 * 품목 단위 지시서로 나가는 줄은 재고를 나눈 결과(`itemLevelShares`)의 못 채운 양이 그대로 부족이고, 나머지 초과분만 앞의 규칙으로
 * 나눈다 — 재고 없이 낸 요청 때문에 LOT 을 이미 잡은 요청이 모자라 보이지 않게(사용자 결정 2026-12-26).
 */
export function distributeWithShares(excess: Prisma.Decimal, lines: readonly PlannedLine[], shares: ReadonlyMap<bigint, StockShare>): LineShortage[] {
  const noStock = lines.flatMap((line) => {
    const qty = shares.get(line.requestLineId)?.noStockQty ?? ZERO;
    return qty.gt(0) ? [{ requestLineId: line.requestLineId, requestId: line.requestId, shortageQty: qty }] : [];
  });
  const rest = noStock.reduce((left, line) => left.minus(line.shortageQty), excess);
  return [...noStock, ...distributeShortage(rest, lines.filter((line) => !shares.has(line.requestLineId)))];
}

/** 줄 단위 예정. `warehouseIds` 를 비우면 공장의 모든 출발 창고다(`plantId` 필수). */
export async function plannedLines(
  db: Prisma.TransactionClient,
  scope: { warehouseIds?: bigint[]; plantId?: bigint; itemIds?: bigint[]; requestTypeCode?: string; ignorePlans?: boolean },
): Promise<PlannedLine[]> {
  const rows = await db.material_issue_request_line.findMany({
    where: {
      ...(scope.itemIds === undefined ? {} : { item_id: { in: scope.itemIds } }),
      material_issue_request: {
        ...(scope.requestTypeCode === undefined ? {} : { request_type_code: scope.requestTypeCode }),
        status_code: { in: ACTIVE_REQUEST_STATUSES },
        closed_at: null,
        source_warehouse_id: scope.warehouseIds === undefined ? { not: null } : { in: scope.warehouseIds },
        ...(scope.plantId === undefined ? {} : { source_warehouse: { plant_id: scope.plantId } }),
      },
    },
    select: {
      material_issue_request_line_id: true,
      item_id: true,
      requested_qty: true,
      material_issue_request: {
        select: { material_issue_request_id: true, source_warehouse_id: true, issue_work_date: true, work_order_id: true },
      },
      picking_line: {
        where: { picking_order: { status_code: { not: PICKING_CANCELLED } } },
        select: { picked_qty: true },
      },
    },
  });
  const workOrderIds = rows.flatMap((row) => (row.material_issue_request.work_order_id == null ? [] : [row.material_issue_request.work_order_id]));
  const covered = await transferCoverage(db, workOrderIds, { ignorePlans: scope.ignorePlans });
  return rows.map((row) => ({
    warehouseId: row.material_issue_request.source_warehouse_id as bigint,
    itemId: row.item_id,
    requestId: row.material_issue_request.material_issue_request_id,
    requestLineId: row.material_issue_request_line_id,
    issueWorkDate: row.material_issue_request.issue_work_date,
    plannedQty: openQty(
      row.requested_qty,
      row.picking_line.reduce((sum, line) => sum.plus(line.picked_qty), ZERO),
    ).minus(covered.get(row.material_issue_request_line_id) ?? ZERO),
  }));
}

/** (창고, 품목)별 예정 합. */
export function sumPlanned(lines: readonly PlannedLine[]): Map<string, Prisma.Decimal> {
  const sums = new Map<string, Prisma.Decimal>();
  for (const line of lines) {
    const key = pairKey(line.warehouseId, line.itemId);
    sums.set(key, (sums.get(key) ?? ZERO).plus(line.plannedQty));
  }
  return sums;
}

/**
 * (창고, 품목)별 가용 합 — 피킹이 집을 수 있는 잔액만(보류·불량 제외 · `PICKABLE_BALANCE` 와 «같은 조건»)이다.
 * LOT 은 거의 다 정상이라, 잔액마다 LOT 을 찾아 정상인지 묻지 않고 정상이 아닌 LOT 을 뺀다(부분 색인 `ix_lot_not_normal`).
 */
export async function availableQty(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  warehouseIds: bigint[],
  itemIds: bigint[],
): Promise<Map<string, Prisma.Decimal>> {
  if (warehouseIds.length === 0 || itemIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ warehouse_id: bigint; item_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT b.warehouse_id, b.item_id, sum(b.available_qty) AS qty
      FROM inventory.inventory_balance b
     WHERE b.warehouse_id = ANY(${warehouseIds}::bigint[]) AND b.item_id = ANY(${itemIds}::bigint[]) AND b.lot_id IS NOT NULL
       AND b.inventory_status_code = 'AVAILABLE' AND b.available_qty > 0 AND b.quality_status_code = ANY(${LOT_JUDGED_QUALITIES}::text[])
       AND NOT EXISTS (SELECT 1 FROM trace.lot l WHERE l.lot_id = b.lot_id AND l.status_code <> 'NORMAL')
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = b.lot_id AND h.released_at IS NULL)
     GROUP BY b.warehouse_id, b.item_id`;
  return new Map(rows.map((row) => [pairKey(row.warehouse_id, row.item_id), row.qty]));
}

/** 쓸 수 있는 양 = 가용 − 예정(음수일 수 있다). 출발 창고 선택과 새 요청 상한이 같은 식이다. */
export async function freeQty(
  db: Prisma.TransactionClient,
  warehouseIds: bigint[],
  itemIds: bigint[],
): Promise<{ available: Map<string, Prisma.Decimal>; planned: Map<string, Prisma.Decimal> }> {
  const [available, lines] = await Promise.all([
    availableQty(db, warehouseIds, itemIds),
    plannedLines(db, { warehouseIds, itemIds }),
  ]);
  return { available, planned: sumPlanned(lines) };
}

/**
 * (창고, 품목) 쌍마다 트랜잭션 자물쇠. 같은 재고를 두 요청이 약속하지 않게 한다(SC-004) — 읽고 나서 만드는
 * 사이를 막는다. ⭐ 정렬된 순서로 잡아 교착을 피한다. 트랜잭션이 끝나면 풀린다.
 */
export async function lockPairs(
  tx: Prisma.TransactionClient,
  pairs: readonly { warehouseId: bigint; itemId: bigint }[],
): Promise<void> {
  const keys = [...new Set(pairs.map((pair) => `mir:${pairKey(pair.warehouseId, pair.itemId)}`))].sort();
  if (keys.length === 0) return;
  // 한 문장으로 잡는다 — ORDER BY 가 잡는 순서를 정한다.
  await tx.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(k, 0))::text
      FROM unnest(${keys}::text[]) AS k ORDER BY k`;
}

/**
 * 동적 부족(FR-014·018) — 예정이 지금 가용을 넘은 (창고, 품목)과 그 초과분을 받는 요청 줄. 저장하지 않는다 —
 * 재고가 움직일 때마다 갱신해야 해서다.
 */
export async function dynamicShortages(
  db: Prisma.TransactionClient,
  scope: { plantId?: bigint; warehouseId?: bigint },
): Promise<DynamicShortage[]> {
  const lines = await plannedLines(db, {
    ...(scope.plantId === undefined ? {} : { plantId: scope.plantId }),
    ...(scope.warehouseId === undefined ? {} : { warehouseIds: [scope.warehouseId] }),
  });
  if (lines.length === 0) return [];
  const planned = sumPlanned(lines);
  const warehouseIds = [...new Set(lines.map((line) => line.warehouseId))];
  const [available, shares] = await Promise.all([
    availableQty(db, warehouseIds, [...new Set(lines.map((line) => line.itemId))]),
    itemLevelShares(db, warehouseIds),
  ]);
  const cover = await regrindCover(db, lines);
  const result: DynamicShortage[] = [];
  for (const [key, plannedQty] of planned) {
    const pairLines = lines.filter((line) => pairKey(line.warehouseId, line.itemId) === key);
    const availableQty = (available.get(key) ?? ZERO).plus(regrindShare(cover, pairLines, plannedQty.minus(available.get(key) ?? ZERO)));
    const excess = plannedQty.minus(availableQty);
    if (excess.lte(0)) continue;
    result.push({
      warehouseId: pairLines[0].warehouseId,
      itemId: pairLines[0].itemId,
      availableQty,
      plannedQty,
      shortageQty: excess,
      lines: distributeWithShares(excess, pairLines, shares),
    });
  }
  return result;
}

/** 신재 가용으로 못 덮은 `excess` 가운데 재생재가 덮는 양 — 출고 작업일이 이른 줄부터 요청마다 상한까지. */
function regrindShare(cover: RegrindCover, lines: readonly PlannedLine[], excess: Prisma.Decimal): Prisma.Decimal {
  let left = excess;
  let taken = ZERO;
  for (const line of [...lines].sort((a, b) => (a.issueWorkDate?.getTime() ?? 0) - (b.issueWorkDate?.getTime() ?? 0))) {
    if (left.lte(0)) break;
    const take = takeRegrind(cover, line, Prisma.Decimal.min(left, line.plannedQty));
    taken = taken.plus(take);
    left = left.minus(take);
  }
  return taken;
}
