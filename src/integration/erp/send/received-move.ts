import { PrismaService } from '../../../prisma/prisma.service';
import { StockLine, StockWarehouse } from './stock-ledger';

type Row = { line_id: bigint; warehouse_id: bigint; warehouse_code: string; warehouse_type_code: string; plant_code: string };

/**
 * 받은 양만 ERP 로 보내는 이동(이동 중 재고 · 사용자 결정 2026-12-21)의 받은 줄마다 보낸 창고 — 받은 원장 줄은 두 끝이 모두 받은 창고다.
 * 이동 중 출고의 수령은 출고 원장 줄에서, 재고 이동의 도착은 이동 전표에서 찾는다. 받은 줄이 아니면 맵에 없다.
 */
export async function sentWarehouses(prisma: PrismaService, lines: readonly StockLine[]): Promise<ReadonlyMap<bigint, StockWarehouse>> {
  const within = lines.filter((line) => line.from !== null && line.from.id === line.to?.id).map((line) => line.id);
  if (within.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT s.line_id, w.warehouse_id, w.warehouse_code, w.warehouse_type_code, p.plant_code
      FROM (
        SELECT srl.inventory_transaction_line_id AS line_id, o.from_warehouse_id AS warehouse_id
          FROM logistics.shopfloor_receipt_line srl
          JOIN logistics.goods_issue_line gil ON gil.goods_issue_line_id = srl.goods_issue_line_id
          JOIN inventory.inventory_transaction_line o ON o.inventory_transaction_line_id = gil.inventory_transaction_line_id
         WHERE srl.inventory_transaction_line_id = ANY(${within}::bigint[])
        UNION ALL
        SELECT stl.receipt_transaction_line_id, st.from_warehouse_id
          FROM logistics.stock_transfer_line stl
          JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id AND st.erp_move_daily
         WHERE stl.receipt_transaction_line_id = ANY(${within}::bigint[])) s
      JOIN mdm.warehouse w ON w.warehouse_id = s.warehouse_id
      JOIN mdm.plant p ON p.plant_id = w.plant_id`;
  return new Map(rows.map((row) => [row.line_id, {
    id: row.warehouse_id, code: row.warehouse_code, typeCode: row.warehouse_type_code, plantCode: row.plant_code,
  }]));
}
