import { Prisma } from '@prisma/client';

import { OutboxService } from '../outbox';
import { lockBalancesInOrder } from './balance-lock';
import { assertOpenLocations } from './closed-location';
import { enqueueStockSend } from './erp-stock-send';
import { assertLeafDestinations } from './leaf-location';
import { assertAllowedItems } from './location-item';
import { PostingEndpoint, PostingInput, PostingLine, PostingResult } from './posting.types';

type Tx = Prisma.TransactionClient;
type Receipt = PostingLine & { to: PostingEndpoint };

const keyOf = (idempotencyKey: string, businessDate: string) => `${idempotencyKey}|${businessDate}`;

const balanceKey = (line: Receipt) => [line.to.warehouseId, line.to.locationId, line.itemId, line.lotId ?? 0, line.to.qualityStatusCode,
  line.to.inventoryStatusCode, line.ownershipTypeCode, line.ownerPartnerId ?? 0].join('|');

/**
 * 모든 줄이 받기만 하고, 멱등 키와 잔액 행이 건끼리도 겹치지 않는가 — 그래야 건마다 `post()` 한 결과와 순서 없이 같다.
 * 내보내는 줄은 음수 판정이, 같은 행을 두 번 받는 줄은 전기 뒤 잔량이 앞선 건에 달린다.
 */
export function receivesOnlyOnce(inputs: readonly PostingInput[]): boolean {
  const keys = new Set<string>();
  const balances = new Set<string>();
  for (const input of inputs) {
    const key = keyOf(input.idempotencyKey, input.businessDate);
    if (keys.has(key)) return false;
    keys.add(key);
    for (const line of input.lines) {
      if (line.from !== undefined || line.to === undefined) return false;
      const balance = balanceKey(line as Receipt);
      if (balances.has(balance)) return false;
      balances.add(balance);
    }
  }
  return true;
}

/**
 * `receivesOnlyOnce` 를 지난 여러 건을 문장 몇 개로 전기한다 — 남기는 머리 · 줄 · 잔액 · 전기 뒤 잔량 · ERP 송신은 건마다
 * `post()` 한 것과 같다. 재고 직접 등록 엑셀 묶음(최대 5,000건 · omf-all-around#509)이 건마다 왕복 열 번을 돌면
 * 승인 응답이 앞단(nginx) 대기 60초를 넘는다.
 */
export async function postReceipts(tx: Tx, outbox: OutboxService, inputs: readonly PostingInput[]): Promise<PostingResult[]> {
  const posted = await alreadyPosted(tx, inputs);
  const fresh = inputs.filter((input) => !posted.has(keyOf(input.idempotencyKey, input.businessDate)));
  const receipts = fresh.flatMap((input) => input.lines as Receipt[]);
  await assertLeafDestinations(tx, receipts);
  await assertAllowedItems(tx, receipts);
  const orgs = await orgAxes(tx, receipts);
  const orgOf = (line: Receipt) => orgs.get(BigInt(line.to.warehouseId)) as OrgAxis;
  // 받는 쪽만이라 `post()` 가 잠그는 키(from · to)와 같다 — 순서도 같은 함수가 정한다.
  await lockBalancesInOrder(tx, receipts.map((line) => ({
    ...orgOf(line),
    warehouseId: BigInt(line.to.warehouseId), locationId: BigInt(line.to.locationId),
    itemId: BigInt(line.itemId), lotKey: BigInt(line.lotId ?? 0),
  })));

  const headers = await tx.inventory_transaction.createManyAndReturn({
    data: fresh.map((input) => ({
      business_date: new Date(input.businessDate),
      transaction_no: input.transactionNo,
      transaction_type_code: input.transactionTypeCode,
      plant_id: input.plantId,
      occurred_at: input.occurredAt,
      source_document_type_code: input.sourceDocumentTypeCode,
      source_document_id: input.sourceDocumentId,
      status_code: input.statusCode,
      idempotency_key: input.idempotencyKey,
      ...(input.createdBy === undefined ? {} : { created_by: input.createdBy }),
    })),
    select: { inventory_transaction_id: true, idempotency_key: true, business_date: true },
  });
  const ids = new Map(headers.map((row) => [keyOf(row.idempotency_key, day(row.business_date)), row.inventory_transaction_id]));
  const idOf = (input: PostingInput) => ids.get(keyOf(input.idempotencyKey, input.businessDate)) as bigint;

  const at = fresh.flatMap((input) => input.lines.map(() => input.occurredAt));
  const after = await receive(tx, receipts.map((line, i) => ({ line, org: orgOf(line), at: at[i] })));
  await assertOpenLocations(tx, receipts);
  let index = 0;
  await insertLines(tx, fresh.flatMap((input) => (input.lines as Receipt[]).map((line, lineIndex) => ({
    transaction_id: String(idOf(input)), business_date: input.businessDate, line_no: lineIndex + 1,
    item_id: line.itemId, lot_id: line.lotId ?? null, qty: String(line.qty), uom_id: line.uomId,
    warehouse_id: line.to.warehouseId, location_id: line.to.locationId, quality: line.to.qualityStatusCode, inventory: line.to.inventoryStatusCode,
    ownership: line.ownershipTypeCode, owner_id: line.ownerPartnerId ?? null, after: String(after[index++]), created_by: input.createdBy ?? null,
  }))));
  for (const input of fresh) {
    await enqueueStockSend(tx, outbox, {
      id: idOf(input), businessDate: input.businessDate, typeCode: input.transactionTypeCode,
      sourceDocumentTypeCode: input.sourceDocumentTypeCode, sourceDocumentId: input.sourceDocumentId,
      lines: input.lines.map((line) => ({ toWarehouseId: line.to?.warehouseId })),
    });
  }

  return inputs.map((input) => {
    const key = keyOf(input.idempotencyKey, input.businessDate);
    const existing = posted.get(key);
    return existing === undefined
      ? { inventoryTransactionId: idOf(input), businessDate: input.businessDate, alreadyPosted: false }
      : { inventoryTransactionId: existing, businessDate: input.businessDate, alreadyPosted: true };
  });
}

interface OrgAxis {
  legalEntityId: bigint;
  businessUnitId: bigint;
  plantId: bigint;
}

const day = (date: Date) => date.toISOString().slice(0, 10);

async function alreadyPosted(tx: Tx, inputs: readonly PostingInput[]): Promise<Map<string, bigint>> {
  const rows = await tx.inventory_transaction.findMany({
    where: {
      idempotency_key: { in: inputs.map((input) => input.idempotencyKey) },
      business_date: { in: [...new Set(inputs.map((input) => input.businessDate))].map((value) => new Date(value)) },
    },
    select: { inventory_transaction_id: true, idempotency_key: true, business_date: true },
  });
  return new Map(rows.map((row) => [keyOf(row.idempotency_key, day(row.business_date)), row.inventory_transaction_id]));
}

async function orgAxes(tx: Tx, lines: readonly Receipt[]): Promise<Map<bigint, OrgAxis>> {
  const warehouses = await tx.warehouse.findMany({
    where: { warehouse_id: { in: [...new Set(lines.map((line) => BigInt(line.to.warehouseId)))] } },
    select: { warehouse_id: true, business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
  });
  return new Map(warehouses.map((row) => [row.warehouse_id, {
    legalEntityId: row.plant.legal_entity_id, businessUnitId: row.business_unit_id, plantId: row.plant_id,
  }]));
}

/** 줄마다 값을 하나씩 묶는 `createMany` 는 줄이 많을수록 몇 배 느리다(실측 2026-12-30) — 한 값으로 넘긴다. */
async function insertLines(tx: Tx, lines: readonly object[]): Promise<void> {
  if (lines.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO inventory.inventory_transaction_line
      (inventory_transaction_id, business_date, line_no, item_id, lot_id, qty, uom_id, to_warehouse_id, to_location_id,
       to_quality_status_code, to_inventory_status_code, ownership_type_code, owner_partner_id, to_qty_after_transaction, created_by)
    SELECT transaction_id, business_date, line_no, item_id, lot_id, qty, uom_id, warehouse_id, location_id,
           quality, inventory, ownership, owner_id, after, created_by
      FROM jsonb_to_recordset(${JSON.stringify(lines)}::jsonb)
        AS r(transaction_id bigint, business_date date, line_no int, item_id bigint, lot_id bigint, qty numeric, uom_id bigint, warehouse_id bigint,
             location_id bigint, quality text, inventory text, ownership text, owner_id bigint, after numeric, created_by bigint)`;
}

/**
 * 줄 전부의 잔액을 한 문장으로 더한다. `moveBalances()` 가 두 걸음인 까닭은 빼는 줄이다 — 받는 줄은 더할 양이 늘 양수라 트리거가
 * 넣기 전의 값을 봐도 막지 않는다. 새 행의 `version_no` 2 는 두 걸음(0 행 만들기 → 더하기)이 남기는 값이다.
 * 칸마다 배열 하나로 넘겨 바인드 수가 줄 수와 상관없다. ⛔ 빈 LOT · 소유자는 0 으로 넘긴다(`balance-moves.ts` `unnested`).
 * 돌려주는 값은 줄 순서의 전기 뒤 잔량이다.
 */
async function receive(tx: Tx, rows: { line: Receipt; org: OrgAxis; at: Date }[]): Promise<Prisma.Decimal[]> {
  if (rows.length === 0) return [];
  const text = (pick: (row: (typeof rows)[number]) => bigint | number | string) => rows.map((row) => String(pick(row)));
  const moved = await tx.$queryRaw<BalanceRow[]>`
    INSERT INTO inventory.inventory_balance AS b
      (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id, quality_status_code, inventory_status_code,
       ownership_type_code, owner_partner_id, on_hand_qty, uom_id, last_transaction_at, version_no)
    SELECT le, bu, plant, wh, loc, item, NULLIF(lot, 0::bigint), quality, status, ownership, NULLIF(owner, 0::bigint), qty, uom, at, 2
      FROM unnest(
        ${text((r) => r.org.legalEntityId)}::bigint[], ${text((r) => r.org.businessUnitId)}::bigint[],
        ${text((r) => r.org.plantId)}::bigint[], ${text((r) => r.line.to.warehouseId)}::bigint[],
        ${text((r) => r.line.to.locationId)}::bigint[], ${text((r) => r.line.itemId)}::bigint[],
        ${text((r) => r.line.lotId ?? 0)}::bigint[], ${text((r) => r.line.to.qualityStatusCode)}::text[],
        ${text((r) => r.line.to.inventoryStatusCode)}::text[], ${text((r) => r.line.ownershipTypeCode)}::text[],
        ${text((r) => r.line.ownerPartnerId ?? 0)}::bigint[], ${text((r) => r.line.uomId)}::bigint[],
        ${text((r) => r.line.qty)}::numeric[], ${text((r) => r.at.toISOString())}::timestamptz[]
      ) AS v(le, bu, plant, wh, loc, item, lot, quality, status, ownership, owner, uom, qty, at)
    ON CONFLICT (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id,
                 COALESCE(lot_id, 0::bigint), quality_status_code, inventory_status_code,
                 ownership_type_code, COALESCE(owner_partner_id, 0::bigint))
    DO UPDATE SET on_hand_qty = b.on_hand_qty + EXCLUDED.on_hand_qty, last_transaction_at = EXCLUDED.last_transaction_at, version_no = b.version_no + 1
    RETURNING concat_ws('|', b.warehouse_id, b.location_id, b.item_id, COALESCE(b.lot_id, 0), b.quality_status_code, b.inventory_status_code,
                        b.ownership_type_code, COALESCE(b.owner_partner_id, 0)) AS key, b.on_hand_qty`;
  const after = new Map(moved.map((row) => [row.key, row.on_hand_qty]));
  return rows.map((row) => after.get(balanceKey(row.line)) as Prisma.Decimal);
}

/** `key` 는 `balanceKey` 와 같은 글자다 — 한 묶음의 잔액 행은 겹치지 않는다(`receivesOnlyOnce`). */
interface BalanceRow { key: string; on_hand_qty: Prisma.Decimal }
