import { Prisma } from '@prisma/client';

import { loadStockUomTable, toStockUom, type StockUomTable } from '../bom/stock-uom';
import { issueMaterialLotBatchWithin, type MaterialLotBatchActor, type MaterialPackageInput } from './lot-registry-batch';
import type { Tx } from './lot-registry.service';

// 자재 관리 LOT 을 P/O 몫만큼 미리 만든다(피처 014 · data-model §4 · R-2·R-3). ⭐ P/O 라인마다 따로 센다(사용자 2026-12-02) —
// 라인의 만들 양 = 그 라인의 남은 양 − 그 라인 몫 자동 LOT 중 받은 양에 아직 들어가지 않은 합. 다른 라인의 LOT 은 보지 않고 나머지를
// 패키징 크기로 올리지도 않아, 라인마다 LOT 합이 남은 양과 같다. 입하 마감도 LOT 의 라인부터 채운다(`allocateByOrderAge`).
export type MaterialLotDefaultsStatus = 'OK' | 'NO_DEFAULT' | 'NO_CONVERSION';

/** LOT 하나의 수량(품목 기본 단위)과 LOT 당 패키징 수량(없으면 패키징 없는 LOT). */
export interface MaterialLotDefaults {
  lotQty: Prisma.Decimal;
  packageCount: number | null;
}

/** 발주일 → P/O 번호 → 라인 번호 차례. 남은 양 = 발주 − 받은 양(0 아래는 0). `ownQty` = 이 라인 몫 자동 LOT 중 받은 양에 아직 들어가지 않은 합. */
export interface PoPlanLine {
  purchaseOrderLineId: bigint;
  remainingQty: Prisma.Decimal;
  ownQty?: Prisma.Decimal;
}

export interface PlannedLot {
  purchaseOrderLineId: bigint;
  qty: Prisma.Decimal;
  packageCount: number | null;
  qtyPerPackage: Prisma.Decimal | null;
}

const ZERO = new Prisma.Decimal(0);

interface ItemLotDefaults {
  item_id: bigint;
  default_lot_storage_uom_id: bigint | null;
  default_production_lot_size: Prisma.Decimal | null;
  default_package_count: number | null;
}

export function materialLotDefaultsOf(
  item: ItemLotDefaults,
  table: StockUomTable,
): { status: 'OK'; defaults: MaterialLotDefaults } | { status: 'NO_DEFAULT' | 'NO_CONVERSION' } {
  if (item.default_lot_storage_uom_id === null || item.default_production_lot_size === null) return { status: 'NO_DEFAULT' };
  const converted = toStockUom(table, item.item_id, item.default_lot_storage_uom_id, item.default_production_lot_size);
  if (converted.stockQty === null || converted.stockQty.lessThanOrEqualTo(0)) return { status: 'NO_CONVERSION' };
  return { status: 'OK', defaults: { lotQty: converted.stockQty, packageCount: item.default_package_count } };
}

/**
 * 라인마다 기본 크기 LOT 과 나머지 LOT 하나 — 나머지는 남은 만큼만이다(올리지 않는다). 그 라인 몫 자동 LOT 이 남은 양을 넘어도
 * (P/O 감량·넘는 양의 다른 라인 입하 배정) 다른 라인의 만들 양은 줄지 않는다.
 * ⭐ `defaults` 가 없으면(품목 LOT 기본값·환산 없음) 라인마다 모자란 양 전체를 패키징 없는 LOT 하나로 만든다 — 크기를 모르니
 * 일단 하나로 두고 사람이 포장 단위를 넣어 나눈다(사용자 2026-12-02). 이 LOT 도 P/O 라인을 기억해 입하 마감이 그 라인부터 채운다.
 */
export function planMaterialLotShares(lines: readonly PoPlanLine[], defaults: MaterialLotDefaults | null): PlannedLot[] {
  const packSize = defaults === null ? null : packageSizeOf(defaults);
  const planned: PlannedLot[] = [];
  for (const line of lines) {
    const need = Prisma.Decimal.max(ZERO, line.remainingQty).minus(line.ownQty ?? ZERO);
    if (need.lessThanOrEqualTo(0)) continue;
    if (defaults === null) {
      planned.push(lotOf(line.purchaseOrderLineId, need, null, null));
      continue;
    }
    const size = defaults.lotQty;
    const full = need.dividedToIntegerBy(size).toNumber();
    for (let i = 0; i < full; i += 1) planned.push(lotOf(line.purchaseOrderLineId, size, defaults.packageCount, packSize));
    const rest = need.minus(size.times(full));
    if (rest.greaterThan(0)) planned.push(restLotOf(line.purchaseOrderLineId, rest, packSize));
  }
  return planned;
}

/**
 * 수량 하나의 패키징 — 봉지 크기의 배수면 그 봉지 수, 봉지 하나보다 작으면 봉지 하나(1 × 수량), 봉지 여럿에 낱개가 섞이면
 * 패키징 없음(null)이다(`ck_lot_package` 가 「수 × 봉지당 양 = 수량」을 요구한다). 봉지째 오면 출력 전 수정(FR-016)으로 고친다.
 */
export function packagingOf(qty: Prisma.Decimal, packSize: Prisma.Decimal | null): { count: number; qtyPerPackage: Prisma.Decimal } | null {
  if (packSize === null) return null;
  if (qty.lessThan(packSize)) return { count: 1, qtyPerPackage: qty };
  const packs = qty.dividedBy(packSize);
  return packs.isInteger() ? { count: packs.toNumber(), qtyPerPackage: packSize } : null;
}

function restLotOf(lineId: bigint, rest: Prisma.Decimal, packSize: Prisma.Decimal | null): PlannedLot {
  const pack = packagingOf(rest, packSize);
  return lotOf(lineId, rest, pack?.count ?? null, pack?.qtyPerPackage ?? null);
}

/**
 * 봉지당 양 = 기본 단위로 바꾼 LOT 크기 ÷ 패키징 수(6자리 = `qty_per_package` scale).
 * ⚠️ 딱 떨어지지 않으면 알림 없이 **패키징 없는 LOT** 으로 만든다(T049) — `ck_lot_package` 가 「수 × 봉지당 양 = 수량」을 요구해서다.
 * 품목 저장(W-06-05 `assertPackageDefault`)이 환산까지 넣어 이런 기본값을 막으므로, 여기에 오는 것은 그 검사 전에 저장된 옛 데이터이거나
 * 저장 뒤 환산 비율이 바뀐 경우뿐이다. 그때도 생성을 멈추지 않고 작업자가 출력 전 수정(FR-016)으로 패키징을 붙인다.
 */
export function packageSizeOf(defaults: MaterialLotDefaults): Prisma.Decimal | null {
  if (defaults.packageCount === null) return null;
  const packSize = defaults.lotQty.dividedBy(defaults.packageCount).toDecimalPlaces(6);
  return packSize.times(defaults.packageCount).equals(defaults.lotQty) ? packSize : null;
}

function lotOf(lineId: bigint, qty: Prisma.Decimal, packageCount: number | null, qtyPerPackage: Prisma.Decimal | null): PlannedLot {
  return { purchaseOrderLineId: lineId, qty, packageCount: qtyPerPackage === null ? null : packageCount, qtyPerPackage };
}

export interface EnsureMaterialLotsInput {
  plantId: number;
  supplierId: number;
  itemId: number;
  upTo: number; // 이번에 만들 수 있는 최대 개수(쪽 단위)
  businessDate: string;
  /** 주면 그 P/O 라인 몫만 만든다 — P/O 별 라벨 발행(사용자 2026-11-30). */
  purchaseOrderLineId?: number;
  /** 주면 입고창고(SL_CD)가 이 코드이거나 없는 라인만 본다 — 창고가 지정된 POP 단말(사용자 2026-12-13·14). */
  storageLocationCode?: string | null;
}

export interface EnsureMaterialLotsResult {
  status: MaterialLotDefaultsStatus;
  createdLotIds: bigint[];
  creatableRemaining: number; // 이번에 만든 뒤에도 아직 만들 수 있는 개수
}

/**
 * 잠금(공장·공급사·품목) 안에서 계산하고 `upTo` 개까지 라인 차례로 만든다 — 동시에 골라도 두 번째 요청은 첫 요청이 만든 것을 보고
 * 계산한다(SC-002). 라인마다 묶음 하나(`AUTO`), 나머지 LOT 은 수량이 달라 따로 묶음. 번호 충돌 재시도는 호출자 몫이다.
 */
export async function ensureMaterialLotsWithin(
  tx: Tx,
  input: EnsureMaterialLotsInput,
  actor: MaterialLotBatchActor,
): Promise<EnsureMaterialLotsResult> {
  await lockMaterialLotPlanWithin(tx, input);
  const plan = await planMaterialLotsWithin(tx, input);
  const lineId = input.purchaseOrderLineId === undefined ? undefined : BigInt(input.purchaseOrderLineId);
  const lots = lineId === undefined ? plan.lots : plan.lots.filter((lot) => lot.purchaseOrderLineId === lineId);
  const toMake = lots.slice(0, Math.max(0, input.upTo));
  const createdLotIds: bigint[] = [];
  for (const group of sameLotRuns(toMake)) {
    const { lot } = group;
    const pack: MaterialPackageInput | null = plan.packageUomId === null || lot.packageCount === null || lot.qtyPerPackage === null
      ? null : { uomId: Number(plan.packageUomId), count: lot.packageCount, qtyPerPackage: lot.qtyPerPackage.toNumber() };
    const created = await issueMaterialLotBatchWithin(tx, {
      plantId: input.plantId, supplierId: input.supplierId, itemId: input.itemId, lotQty: lot.qty.toNumber(),
      package: pack, lotCount: group.count, businessDate: input.businessDate,
    }, actor, 'AUTO');
    await tx.material_lot_po_plan.createMany({
      data: created.lotIds.map((lotId) => ({ lot_id: lotId, purchase_order_line_id: lot.purchaseOrderLineId })),
    });
    createdLotIds.push(...created.lotIds);
  }
  return { status: plan.status, createdLotIds, creatableRemaining: lots.length - toMake.length };
}

/** 같은 라인·같은 수량이 이어지면 한 묶음 — 묶음은 수량·패키징이 하나다(`ck_material_lot_batch_package`). */
function sameLotRuns(lots: readonly PlannedLot[]): { lot: PlannedLot; count: number }[] {
  const runs: { lot: PlannedLot; count: number }[] = [];
  for (const lot of lots) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.lot.purchaseOrderLineId === lot.purchaseOrderLineId && last.lot.qty.equals(lot.qty)) last.count += 1;
    else runs.push({ lot, count: 1 });
  }
  return runs;
}

/** (공장·공급사·품목) 트랜잭션 자물쇠 — 같은 트랜잭션이 다시 잡아도 막히지 않아, 호출자가 먼저 잡고 미출력 수를 세도 된다. */
export async function lockMaterialLotPlanWithin(tx: Tx, combo: { plantId: number; supplierId: number; itemId: number }): Promise<void> {
  await lockMaterialLotPlansWithin(tx, [combo]);
}

/** 여러 조합을 한 번에 — 키 순으로 잡아 조합이 겹치는 두 묶음이 서로 막지 않는다. */
export async function lockMaterialLotPlansWithin(
  tx: Tx, combos: readonly { plantId: number | bigint; supplierId: number | bigint; itemId: number | bigint }[],
): Promise<void> {
  const keys = [...new Set(combos.map((combo) =>
    `material-lot-po-plan:${String(combo.plantId)}:${String(combo.supplierId)}:${String(combo.itemId)}`))].sort();
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(k.key, 0))::text FROM unnest(${keys}::text[]) WITH ORDINALITY AS k(key, n) ORDER BY k.n`;
}

/** 기본값이 없어도(`NO_DEFAULT`·`NO_CONVERSION`) `lots` 가 있다 — 라인마다 LOT 하나. */
export interface MaterialLotComboPlan {
  status: MaterialLotDefaultsStatus;
  lots: PlannedLot[];
  packageUomId: bigint | null;
}

export function materialLotComboKey(supplierId: bigint | number, itemId: bigint | number): string {
  return `${String(supplierId)}:${String(itemId)}`;
}

/** 만들지 않고 계산만 — 목록의 「만들 수 있는 수」도 이것을 쓴다. */
export async function planMaterialLotsWithin(
  tx: Tx,
  input: Pick<EnsureMaterialLotsInput, 'plantId' | 'supplierId' | 'itemId' | 'businessDate' | 'storageLocationCode'>,
): Promise<MaterialLotComboPlan> {
  const plan = (await planMaterialLotCombosWithin(tx, input)).get(materialLotComboKey(input.supplierId, input.itemId));
  if (plan === undefined) throw new Error('고른 조합의 계산이 없다');
  return plan;
}

interface ComboLineRow {
  supplier_id: bigint;
  item_id: bigint;
  purchase_order_line_id: bigint;
  remaining_qty: Prisma.Decimal;
}

interface LineOutstandingRow {
  purchase_order_line_id: bigint;
  qty: Prisma.Decimal;
}

/**
 * 공장 안 조합을 한꺼번에 계산한다(키 = `materialLotComboKey`) — 공급사·품목을 주면 그 범위만. P/O 목록은 공장 전체 수로 줄을 세우므로
 * 조합마다 따로 읽지 않고 라인·자동 LOT·품목 기본값을 모아 읽는다. 둘 다 주면 P/O 가 없어도 그 조합은 결과에 있다.
 */
export async function planMaterialLotCombosWithin(
  tx: Tx,
  scope: { plantId: number; businessDate: string; supplierId?: number; itemId?: number; storageLocationCode?: string | null },
): Promise<Map<string, MaterialLotComboPlan>> {
  const narrow = (supplier: Prisma.Sql, item: Prisma.Sql) => Prisma.sql`
    ${scope.supplierId === undefined ? Prisma.empty : Prisma.sql`AND ${supplier} = ${scope.supplierId}`}
    ${scope.itemId === undefined ? Prisma.empty : Prisma.sql`AND ${item} = ${scope.itemId}`}`;
  const [lines, outstanding] = await Promise.all([
    tx.$queryRaw<ComboLineRow[]>`
      SELECT po.supplier_id, pol.item_id, pol.purchase_order_line_id, pol.ordered_qty - pol.received_qty AS remaining_qty
        FROM logistics.purchase_order_line pol
        JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
        JOIN mdm.item i ON i.item_id = pol.item_id AND i.base_uom_id = pol.uom_id
       WHERE po.plant_id = ${scope.plantId} AND po.status_code NOT IN ('CLOSED', 'CANCELLED') AND pol.cancelled_at IS NULL
             ${narrow(Prisma.sql`po.supplier_id`, Prisma.sql`pol.item_id`)}
             ${scope.storageLocationCode == null ? Prisma.empty
               : Prisma.sql`AND (pol.erp_storage_location_code IS NULL OR pol.erp_storage_location_code = ${scope.storageLocationCode})`}
       ORDER BY po.order_date, po.purchase_order_no, pol.line_no`,
    // 받은 양에 아직 들어가지 않은 자동 LOT — 대기(미출력·출력됨), 또는 받았지만 입하 마감 전. 마감되면 `received_qty` 로 넘어간다.
    tx.$queryRaw<LineOutstandingRow[]>`
      SELECT p.purchase_order_line_id, sum(l.initial_qty) AS qty
        FROM trace.material_lot_po_plan p
        JOIN trace.lot l ON l.lot_id = p.lot_id
        JOIN logistics.purchase_order_line pol ON pol.purchase_order_line_id = p.purchase_order_line_id
        JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
        LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id
       WHERE l.plant_id = ${scope.plantId} ${narrow(Prisma.sql`po.supplier_id`, Prisma.sql`l.item_id`)}
         AND (l.lifecycle_status_code = 'WAITING' OR (l.lifecycle_status_code = 'ACTIVE' AND il.status_code = 'RECEIVING'))
       GROUP BY 1`,
  ]);
  const combos = new Map<string, { itemId: bigint; lines: PoPlanLine[] }>();
  const comboOf = (supplierId: bigint, itemId: bigint) => {
    const key = materialLotComboKey(supplierId, itemId);
    const combo = combos.get(key) ?? { itemId, lines: [] };
    combos.set(key, combo);
    return combo;
  };
  if (scope.supplierId !== undefined && scope.itemId !== undefined) comboOf(BigInt(scope.supplierId), BigInt(scope.itemId));
  const ownOf = new Map(outstanding.map((row) => [row.purchase_order_line_id, row.qty]));
  for (const row of lines) {
    comboOf(row.supplier_id, row.item_id).lines.push({
      purchaseOrderLineId: row.purchase_order_line_id, remainingQty: row.remaining_qty, ownQty: ownOf.get(row.purchase_order_line_id),
    });
  }
  const itemIds = [...new Set([...combos.values()].map((combo) => combo.itemId))];
  if (itemIds.length === 0) return new Map();
  const [items, table] = await Promise.all([
    tx.item.findMany({
      where: { item_id: { in: itemIds } },
      select: { item_id: true, default_lot_storage_uom_id: true, default_production_lot_size: true,
        default_package_count: true, default_package_uom_id: true },
    }),
    loadStockUomTable(tx, itemIds, scope.businessDate),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  return new Map([...combos].map(([key, combo]): [string, MaterialLotComboPlan] => {
    const item = itemOf.get(combo.itemId);
    if (item === undefined) throw new Error('조합의 품목이 없다');
    const defaults = materialLotDefaultsOf(item, table);
    const lots = planMaterialLotShares(combo.lines, defaults.status === 'OK' ? defaults.defaults : null);
    return [key, { status: defaults.status, lots, packageUomId: item.default_package_uom_id }];
  }));
}
