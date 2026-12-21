import { Prisma } from '@prisma/client';

import { IN_PROCESS_WAREHOUSE } from '../material-issue/production-warehouse';
import { PostingEndpoint } from './posting.types';

/** 재공창고에 있는 한 LOT 의 잔액 행 하나 — `availableQty` 는 덜어 낼 때마다 줄어든다. */
export interface InProcessRow {
  endpoint: PostingEndpoint;
  availableQty: Prisma.Decimal;
}

/** 덜어 낸 한 조각 — 원장 라인의 `from` 끝과 그 수량. */
export interface InProcessTake {
  from: PostingEndpoint;
  qty: Prisma.Decimal;
}

/**
 * 그 LOT 들의 재공 재고 행을 잠가 읽는다(사용자 결정 2026-12-08 — 창고에 넣기 전의 생산품은 재공에 있다).
 * 재공창고에 있고 쓸 수 있는 양이 남은 행만이다 — 오는 중(이동 중) 행은 아직 받지 않아 뺀다. 재공에서 꺼내는 길(실적 정정·제품 입고·투입)이 같은 행을 본다.
 * ⛔ 잔액 id 오름차순으로 잠근다 — `lockBalancesInOrder` 와 순서가 갈리면 두 경로가 같은 두 행을 반대로 잡는다.
 */
export function lockInProcessRows(tx: Prisma.TransactionClient, lotIds: readonly bigint[]): Promise<Map<bigint, InProcessRow[]>> {
  return inProcessRows(tx, lotIds, true);
}

/** 잠그지 않고 읽는다 — 조회용(`product-receivable.ts`). */
export function readInProcessRows(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[]): Promise<Map<bigint, InProcessRow[]>> {
  return inProcessRows(db, lotIds, false);
}

async function inProcessRows(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[], lock: boolean): Promise<Map<bigint, InProcessRow[]>> {
  const result = new Map<bigint, InProcessRow[]>();
  if (lotIds.length === 0) return result;
  const rows = await db.$queryRaw<{
    lot_id: bigint; warehouse_id: bigint; location_id: bigint; quality_status_code: string; inventory_status_code: string; available_qty: Prisma.Decimal;
  }[]>`
    SELECT b.lot_id, b.warehouse_id, b.location_id, b.quality_status_code, b.inventory_status_code, b.available_qty
      FROM inventory.inventory_balance b
      JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
     WHERE b.lot_id = ANY(${[...lotIds]}::bigint[])
       AND w.warehouse_type_code = ${IN_PROCESS_WAREHOUSE}
       AND b.available_qty > 0
       AND b.inventory_status_code <> 'IN_TRANSIT'
     ORDER BY b.inventory_balance_id
       ${lock ? Prisma.sql`FOR UPDATE OF b` : Prisma.empty}`;
  for (const row of rows) {
    const list = result.get(row.lot_id) ?? [];
    list.push({
      endpoint: {
        warehouseId: Number(row.warehouse_id), locationId: Number(row.location_id),
        qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
      },
      availableQty: row.available_qty,
    });
    result.set(row.lot_id, list);
  }
  return result;
}

/** 그 행들에 남은 재공 수량 합. */
export function inProcessQty(rows: readonly InProcessRow[] | undefined): Prisma.Decimal {
  return (rows ?? []).reduce((sum, row) => sum.plus(row.availableQty), new Prisma.Decimal(0));
}

/**
 * `qty` 를 행들에서 앞에서부터 덜어 낸다. 덜어 낸 만큼 행의 남은 양이 줄어 같은 요청의 다음 줄이 이어 쓴다.
 * 모자라면 null 이고 행은 그대로다 — 일부만 덜어 내지 않는다.
 */
export function takeInProcess(rows: InProcessRow[] | undefined, qty: Prisma.Decimal): InProcessTake[] | null {
  if (inProcessQty(rows).lessThan(qty)) return null;
  const takes: InProcessTake[] = [];
  let left = qty;
  for (const row of rows ?? []) {
    if (left.lte(0)) break;
    const part = Prisma.Decimal.min(left, row.availableQty);
    if (part.lte(0)) continue;
    takes.push({ from: row.endpoint, qty: part });
    row.availableQty = row.availableQty.minus(part);
    left = left.minus(part);
  }
  return takes;
}
