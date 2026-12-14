import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';

/**
 * 창고가 지정된 POP 단말은 입고창고(SL_CD)가 그 창고인 P/O 라인만 다룬다(사용자 2026-12-13).
 * SL_CD 는 받을 때 공백을 지워 두고, MES 창고와는 코드가 같으면 같은 창고다(ERP W/O 완제품 창고와 같은 맞춤).
 * SL_CD 가 없는 라인(MES 에서 만든 P/O)은 어느 단말에나 보인다. `null` = 거르지 않음(창고 없는 단말·관리웹).
 */
export type TerminalWarehouseCode = string | null;

export async function terminalWarehouseCode(prisma: PrismaService, warehouseId: bigint | null): Promise<TerminalWarehouseCode> {
  if (warehouseId === null) return null;
  const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: warehouseId }, select: { warehouse_code: true } });
  return warehouse.warehouse_code;
}

export function lineInWarehouseWhere(code: TerminalWarehouseCode): Prisma.purchase_order_lineWhereInput {
  return code === null ? {} : { OR: [{ erp_storage_location_code: null }, { erp_storage_location_code: code }] };
}

/** `l` 별칭의 LOT 이 다른 창고 라인 몫(자동 LOT)이 아니다 — 수동 LOT·SL_CD 없는 라인 몫은 남는다. */
export function lotInWarehouseSql(code: TerminalWarehouseCode): Prisma.Sql {
  return code === null ? Prisma.empty : Prisma.sql`AND NOT EXISTS (
    SELECT 1 FROM trace.material_lot_po_plan wp
      JOIN logistics.purchase_order_line wl ON wl.purchase_order_line_id = wp.purchase_order_line_id
     WHERE wp.lot_id = l.lot_id AND wl.erp_storage_location_code IS NOT NULL AND wl.erp_storage_location_code <> ${code})`;
}

/** `pol` 별칭의 라인에 거는 같은 조건. */
export function lineInWarehouseSql(code: TerminalWarehouseCode): Prisma.Sql {
  return code === null ? Prisma.empty : Prisma.sql`AND (pol.erp_storage_location_code IS NULL OR pol.erp_storage_location_code = ${code})`;
}
