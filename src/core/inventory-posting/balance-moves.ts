import { Prisma } from '@prisma/client';

import { PostingEndpoint, PostingLine } from './posting.types';

type Tx = Prisma.TransactionClient;
type Org = { legalEntityId: bigint; businessUnitId: bigint; plantId: bigint };

/** 한 전기가 건드리는 잔액 행 하나 — 줄 여럿이 같은 행을 옮기면 차례대로 쌓는다. */
interface Row {
  org: Org;
  endpoint: PostingEndpoint;
  /** 이 행을 처음 건드린 줄 — 행이 없으면 이 줄의 단위로 만든다. */
  line: PostingLine;
  /** 전기가 끝났을 때의 변화. */
  net: Prisma.Decimal;
  /** 차례대로 옮길 때 가장 낮았던 변화. */
  low: Prisma.Decimal;
  hits: number;
}

/** 줄 하나의 전기 «뒤» 잔량 — 끝이 없는 쪽은 `null`. */
export interface MovedLine {
  from: Prisma.Decimal | null;
  to: Prisma.Decimal | null;
}

/**
 * 줄 전부의 from·to 를 잔액 행마다 한 번에 옮기고 줄마다 옮긴 «뒤»의 잔량을 준다 — 줄 순서대로 한 끝씩 옮긴 것과 같다.
 * 끝마다 왕복 둘씩 돌면 소포장 500조각 출고가 이것만 4,000번이다.
 *
 * ⛔ `INSERT … ON CONFLICT DO UPDATE` 를 쓸 수 없다. `check_balance_qty()` 가 **BEFORE INSERT** 라 PostgreSQL 이 충돌을
 * 감지하기 «전»에 트리거를 돌린다 — 출고(음수)면 병합되기 전에 「음수재고 미허용」으로 걸린다(실측). 그래서 두 걸음이다.
 *   ① 잔량 0 인 행을 `ON CONFLICT DO NOTHING` 으로 만든다 — 0 은 언제나 트리거를 지난다.
 *   ② 그 행을 UPDATE 한다 — ①이 행의 존재를 보장하므로 경합이 없다.
 * ⛔ 원시 SQL 인 이유 — 차원 유일 인덱스가 `COALESCE(lot_id, 0)` 같은 표현식 인덱스라 Prisma `upsert` 로 겨냥할 수 없다.
 *
 * ⭐ 한 행을 여러 번 옮기면 «가장 낮았던 값»을 먼저 쓰고 끝 값을 쓴다 — 트리거는 값이 낮을수록 막으므로(음수 · 예약보다
 * 적음) 가장 낮은 값이 지나면 차례대로 옮긴 값이 모두 지난다. 끝 값만 쓰면 중간에 음수였던 전기가 지나간다.
 */
export async function moveBalances(
  tx: Tx,
  occurredAt: Date,
  lines: readonly PostingLine[],
  orgOf: (warehouseId: number) => Org,
): Promise<MovedLine[]> {
  const rows: Row[] = [];
  const indexOf = new Map<string, number>();
  const steps: ({ row: number; moved: Prisma.Decimal } | null)[] = [];
  for (const line of lines) {
    for (const [endpoint, sign] of [[line.from, -1], [line.to, 1]] as const) {
      if (endpoint === undefined) {
        steps.push(null);
        continue;
      }
      const key = [endpoint.warehouseId, endpoint.locationId, line.itemId, line.lotId ?? 0, endpoint.qualityStatusCode,
        endpoint.inventoryStatusCode, line.ownershipTypeCode, line.ownerPartnerId ?? 0].join('|');
      let index = indexOf.get(key);
      if (index === undefined) {
        index = rows.length;
        indexOf.set(key, index);
        rows.push({ org: orgOf(endpoint.warehouseId), endpoint, line, net: new Prisma.Decimal(0), low: new Prisma.Decimal(0), hits: 0 });
      }
      const row = rows[index];
      row.net = row.net.plus(new Prisma.Decimal(line.qty).times(sign));
      if (row.hits === 0 || row.net.lessThan(row.low)) row.low = row.net;
      row.hits += 1;
      steps.push({ row: index, moved: row.net });
    }
  }
  if (rows.length === 0) return lines.map(() => ({ from: null, to: null }));

  await tx.$executeRaw`
    INSERT INTO inventory.inventory_balance
      (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id,
       quality_status_code, inventory_status_code, ownership_type_code, owner_partner_id, on_hand_qty, uom_id)
    SELECT le, bu, plant, wh, loc, item, NULLIF(lot, 0::bigint), quality, status, ownership, NULLIF(owner, 0::bigint), 0, uom
      FROM ${unnested(rows, () => 0, () => 0)}
    ON CONFLICT (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id,
                 COALESCE(lot_id, 0::bigint), quality_status_code, inventory_status_code,
                 ownership_type_code, COALESCE(owner_partner_id, 0::bigint))
    DO NOTHING`;
  const dipped = (row: Row) => row.low.lessThan(row.net);
  const dips = rows.filter(dipped);
  if (dips.length > 0) await add(tx, occurredAt, dips, (row) => row.low, () => 0);
  const settled = await add(tx, occurredAt, rows, (row) => (dipped(row) ? row.net.minus(row.low) : row.net), (row) => row.hits);

  const after = (step: (typeof steps)[number]) =>
    step === null ? null : settled[step.row].minus(rows[step.row].net).plus(step.moved);
  return lines.map((_, index) => ({ from: after(steps[index * 2]), to: after(steps[index * 2 + 1]) }));
}

/** 행마다 `qty` 를 더하고 더한 «뒤»의 값을 행 순서로 준다. 한 문장이 한 행을 한 번만 고친다. */
async function add(
  tx: Tx,
  at: Date,
  rows: readonly Row[],
  qtyOf: (row: Row) => Prisma.Decimal,
  hitsOf: (row: Row) => number,
): Promise<Prisma.Decimal[]> {
  const updated = await tx.$queryRaw<{ k: bigint; on_hand_qty: Prisma.Decimal }[]>`
    UPDATE inventory.inventory_balance b
       SET on_hand_qty = b.on_hand_qty + v.qty, last_transaction_at = ${at}, version_no = b.version_no + v.hits
      FROM ${unnested(rows, qtyOf, hitsOf)}
     WHERE b.legal_entity_id = v.le AND b.business_unit_id = v.bu AND b.plant_id = v.plant
       AND b.warehouse_id = v.wh AND b.location_id = v.loc AND b.item_id = v.item
       AND COALESCE(b.lot_id, 0::bigint) = COALESCE(v.lot, 0::bigint)
       AND b.quality_status_code = v.quality AND b.inventory_status_code = v.status
       AND b.ownership_type_code = v.ownership
       AND COALESCE(b.owner_partner_id, 0::bigint) = COALESCE(v.owner, 0::bigint)
    RETURNING v.k, b.on_hand_qty`;
  const byRow = new Map(updated.map((row) => [Number(row.k), row.on_hand_qty]));
  return rows.map((_, index) => byRow.get(index + 1) as Prisma.Decimal);
}

/**
 * 칸마다 배열 하나로 넘긴다 — 바인드 수가 행 수와 상관없다(`balance-lock.ts` 와 같은 까닭). `k` 는 행 자리(1부터)다.
 * ⛔ 빈 LOT · 소유자는 null 대신 0 으로 넘긴다 — 값과 null 이 섞인 배열은 드라이버가 08P01 로 깨뜨린다(omf-all-around#536).
 */
function unnested(rows: readonly Row[], qtyOf: (row: Row) => Prisma.Decimal | number, hitsOf: (row: Row) => number): Prisma.Sql {
  const text = (pick: (row: Row) => bigint | number | string | Prisma.Decimal) => rows.map((row) => String(pick(row)));
  return Prisma.sql`unnest(
      ${text((r) => r.org.legalEntityId)}::bigint[], ${text((r) => r.org.businessUnitId)}::bigint[],
      ${text((r) => r.org.plantId)}::bigint[], ${text((r) => r.endpoint.warehouseId)}::bigint[],
      ${text((r) => r.endpoint.locationId)}::bigint[], ${text((r) => r.line.itemId)}::bigint[],
      ${text((r) => r.line.lotId ?? 0)}::bigint[], ${text((r) => r.endpoint.qualityStatusCode)}::text[],
      ${text((r) => r.endpoint.inventoryStatusCode)}::text[], ${text((r) => r.line.ownershipTypeCode)}::text[],
      ${text((r) => r.line.ownerPartnerId ?? 0)}::bigint[], ${text((r) => r.line.uomId)}::bigint[],
      ${text(qtyOf)}::numeric[], ${text(hitsOf)}::int[]
    ) WITH ORDINALITY AS v(le, bu, plant, wh, loc, item, lot, quality, status, ownership, owner, uom, qty, hits, k)`;
}
