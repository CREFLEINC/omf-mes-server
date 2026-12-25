import { Prisma } from '@prisma/client';

import { MES_LINK_SUFFIX, outboxMessageKey } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundMessage } from '../outbound-builder';
import { OutboundRows, RelayValues, RowDraft } from '../outbound-rows';
import { RcvTable } from '../rcv-tables';

/** 전표번호 칸(OTHRER_ISSUE_NO · MAT_MOVE_NO) 길이. */
const DOCUMENT_NO_LENGTH = 18;

export interface StockWarehouse {
  id: bigint;
  code: string;
  typeCode: string;
  plantCode: string;
}

/**
 * 재고이동 수불유형. 출발·도착 창고의 공장이 다르면 사업장간이동 T21(사용자 결정 2026-12-24 — PL11 ↔ PL13),
 * 같은 공장이면 자재창고 → 생산창고 T02 · 그 밖 T01(2026-12-11).
 */
export function moveTypeOf(from: Pick<StockWarehouse, 'typeCode' | 'plantCode'>, to: Pick<StockWarehouse, 'typeCode' | 'plantCode'>): string {
  if (from.plantCode !== to.plantCode) return 'T21';
  return from.typeCode === 'MATERIAL' && to.typeCode === 'PRODUCTION' ? 'T02' : 'T01';
}

export interface StockLine {
  id: bigint;
  lotId: bigint | null;
  itemCode: string;
  qty: Prisma.Decimal;
  /** 품목 기본단위로 적힌 줄인가 — ERP 는 기본단위 수량만 받는다(9/3 고객 답). */
  inBaseUnit: boolean;
  from: StockWarehouse | null;
  to: StockWarehouse | null;
}

/** 재고 송신 메시지가 가리키는 원장 거래 하나(`INVENTORY_TRANSACTION`). */
export interface StockLedger {
  id: bigint;
  transactionNo: string;
  typeCode: string;
  occurredAt: Date;
  plantCode: string;
  timezone: string;
  sourceTypeCode: string;
  sourceId: bigint;
  /** 이 거래가 되돌림이면 원 거래 id. */
  reversalOf: bigint | null;
  /** 이 거래를 되돌린 거래가 있다. */
  reversed: boolean;
  lines: StockLine[];
}

const warehouse = {
  select: { warehouse_id: true, warehouse_code: true, warehouse_type_code: true, plant: { select: { plant_code: true } } },
} as const;

export async function readLedger(prisma: PrismaService, message: OutboundMessage): Promise<StockLedger> {
  const payload = message.payload as { businessDate?: unknown } | null;
  if (typeof payload?.businessDate !== 'string') throw new Error(`원장 ${message.targetId} 의 영업일이 메시지에 없다`);
  const row = await prisma.inventory_transaction.findUniqueOrThrow({
    where: {
      inventory_transaction_id_business_date: {
        inventory_transaction_id: message.targetId,
        business_date: new Date(payload.businessDate),
      },
    },
    select: {
      transaction_no: true,
      transaction_type_code: true,
      occurred_at: true,
      source_document_type_code: true,
      source_document_id: true,
      reversal_of_transaction_id: true,
      plant: { select: { plant_code: true, timezone_code: true } },
      _count: { select: { reversed_by_transactions: true } },
      inventory_transaction_line: {
        orderBy: { line_no: 'asc' },
        select: {
          inventory_transaction_line_id: true,
          lot_id: true,
          qty: true,
          uom_id: true,
          item: { select: { item_code: true, base_uom_id: true } },
          warehouse_inventory_transaction_line_from_warehouse_idTowarehouse: warehouse,
          warehouse_inventory_transaction_line_to_warehouse_idTowarehouse: warehouse,
        },
      },
    },
  });
  return {
    id: message.targetId,
    transactionNo: row.transaction_no,
    typeCode: row.transaction_type_code,
    occurredAt: row.occurred_at,
    plantCode: row.plant.plant_code,
    timezone: row.plant.timezone_code,
    sourceTypeCode: row.source_document_type_code,
    sourceId: row.source_document_id,
    reversalOf: row.reversal_of_transaction_id,
    reversed: row._count.reversed_by_transactions > 0,
    lines: row.inventory_transaction_line.map((line) => ({
      id: line.inventory_transaction_line_id,
      lotId: line.lot_id,
      itemCode: line.item.item_code,
      qty: line.qty,
      inBaseUnit: line.uom_id === line.item.base_uom_id,
      from: stockWarehouse(line.warehouse_inventory_transaction_line_from_warehouse_idTowarehouse),
      to: stockWarehouse(line.warehouse_inventory_transaction_line_to_warehouse_idTowarehouse),
    })),
  };
}

function stockWarehouse(
  row: { warehouse_id: bigint; warehouse_code: string; warehouse_type_code: string; plant: { plant_code: string } } | null,
): StockWarehouse | null {
  return row === null
    ? null
    : { id: row.warehouse_id, code: row.warehouse_code, typeCode: row.warehouse_type_code, plantCode: row.plant.plant_code };
}

/**
 * 되돌린 거래 — 원 거래 메시지가 넣은 행마다 취소 행(C). 원 거래가 아직 아무것도 넣지 않았으면(보낼 줄이 없었거나
 * 실패로 남았다) 보낼 것이 없다 — 원 거래는 되돌려진 것을 보고 보내지 않는다.
 */
export async function cancelRows(
  prisma: PrismaService,
  table: RcvTable,
  interfaceCode: string,
  originalId: bigint,
): Promise<RowDraft[]> {
  const key = outboxMessageKey(interfaceCode, String(originalId));
  // 내부 오더를 ERP W/O 에 연결한 뒤 다시 넣은 메시지로 나갔을 수 있다 — 두 키 가운데 하나만 행이 있다.
  const sent = await new OutboundRows(prisma).uncancelledOf(key, key + MES_LINK_SUFFIX);
  return sent.filter((row) => row.tableName === table.name).map((row) => ({ table, values: row.values, cancels: row }));
}

/** 전표 하나에 같이 담기는 값(창고·수불유형·ERP W/O …)과 품목·수량. */
export interface StockPiece {
  document: RelayValues;
  itemCode: string;
  qty: Prisma.Decimal;
}

/**
 * 원장 거래 하나를 전표로 나눈다 — 같이 담기는 값이 같은 것끼리 전표 하나(`{접두어}{원장 id}-{n}`). 키에 LOT·순번이 없어
 * 전표 안에서는 품목마다 한 행이고 LOT 수량을 합친다.
 */
export function stockDrafts(
  table: RcvTable,
  columns: { documentNo: string; qty: string },
  prefix: string,
  ledgerId: bigint,
  common: RelayValues,
  pieces: readonly StockPiece[],
): RowDraft[] {
  const documents = new Map<string, Map<string, { document: RelayValues; itemCode: string; qty: Prisma.Decimal }>>();
  for (const piece of pieces) {
    const key = JSON.stringify(piece.document);
    const items = documents.get(key) ?? new Map();
    documents.set(key, items);
    const seen = items.get(piece.itemCode);
    items.set(piece.itemCode, { ...piece, qty: seen === undefined ? piece.qty : seen.qty.plus(piece.qty) });
  }
  return [...documents.values()].flatMap((items, index) => {
    const documentNo = `${prefix}${ledgerId}-${index + 1}`;
    if (documentNo.length > DOCUMENT_NO_LENGTH) throw new Error(`전표번호 ${documentNo} 가 ${DOCUMENT_NO_LENGTH}자를 넘는다`);
    return [...items.values()].map(({ document, itemCode, qty }) => ({
      table,
      values: { ...common, ...document, [columns.documentNo]: documentNo, ITEM_CD: itemCode, [columns.qty]: qty.toFixed() },
    }));
  });
}
