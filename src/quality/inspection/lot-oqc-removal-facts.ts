import { Prisma } from '@prisma/client';

import { terminalPrintsLabels } from '../../app/document-issue/document-issue-terminal-permission';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';

/** 불량을 빼고 채울 수 없는 이유(계약 `LotOqcLookup.removalBlockedCode`). */
export type LotOqcRemovalBlockedCode = 'SERIAL_LOT' | 'LABEL_NOT_ALLOWED' | 'NOT_IN_STOCK' | 'IN_TRANSIT';

export const LOT_OQC_REMOVAL_BLOCKED_MESSAGE: Readonly<Record<LotOqcRemovalBlockedCode, string>> = {
  SERIAL_LOT: '시리얼 관리 품목은 LOT 에서 불량만 뺄 수 없습니다.',
  LABEL_NOT_ALLOWED: '이 단말은 LOT 라벨을 뽑을 수 없어 불량을 뺄 수 없습니다. 관리자에게 단말의 라벨 출력 설정을 요청하세요.',
  NOT_IN_STOCK: '아직 재고로 잡히지 않은 LOT 이라 불량을 뺄 수 없습니다. 제품 입고를 먼저 하세요.',
  IN_TRANSIT: '창고로 이동 중인 LOT 입니다. 도착을 확정한 뒤 불량을 빼세요.',
};

/** 제품을 빼거나 가져올 수 있는 자리 하나(계약 `LotOqcStockLocation`). */
export interface LotOqcLocation {
  locationId: bigint;
  locationCode: string;
  locationAliasName: string | null;
  systemRoleCode: string | null;
  warehouseId: bigint;
  warehouseCode: string;
  availableQty: Prisma.Decimal;
}

/** 계약 `LotOqcStockLocation`. */
export interface LotOqcLocationView {
  locationId: number;
  locationCode: string;
  locationAliasName: string | null;
  systemRoleCode: string | null;
  warehouseId: number;
  warehouseCode: string;
  availableQty: number;
}

export const locationView = (row: LotOqcLocation): LotOqcLocationView => ({
  locationId: Number(row.locationId), locationCode: row.locationCode, locationAliasName: row.locationAliasName, systemRoleCode: row.systemRoleCode,
  warehouseId: Number(row.warehouseId), warehouseCode: row.warehouseCode, availableQty: row.availableQty.toNumber(),
});

/**
 * 불량을 뺄 자리 — 검사 수량으로 세는 창고(`inspectableStocks`)에 재공창고를 더한 곳에서 쓸 수 있는 수량이 남은 위치다. 위치코드 순.
 * 재공창고가 없는 공장의 입고 전 LOT 은 재고 행이 없어 뺄 자리가 없다.
 */
export async function lotOqcRemovalFacts(
  db: Pick<Prisma.TransactionClient, '$queryRaw' | 'terminal_process'>,
  { plantId, terminalId }: { plantId: bigint; terminalId: bigint },
  lot: { lot_id: bigint; item: { serial_control_type_code: string } },
  withDefect: boolean,
): Promise<{ blocked: LotOqcRemovalBlockedCode | null; locations: LotOqcLocation[] }> {
  if (lot.item.serial_control_type_code !== 'NONE') return { blocked: 'SERIAL_LOT', locations: [] };
  // 불량 LOT 라벨과 수량이 바뀐 라벨을 그 자리에서 다시 붙여야 한다.
  if (!(await terminalPrintsLabels(db, terminalId))) return { blocked: 'LABEL_NOT_ALLOWED', locations: [] };
  const locations = await db.$queryRaw<LotOqcLocation[]>`
    SELECT l.location_id AS "locationId", l.location_code AS "locationCode", l.alias_name AS "locationAliasName",
           l.system_role_code AS "systemRoleCode", w.warehouse_id AS "warehouseId", w.warehouse_code AS "warehouseCode",
           SUM(b.available_qty) AS "availableQty"
      FROM inventory.inventory_balance b
      JOIN mdm.location l ON l.location_id = b.location_id
      JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
     WHERE b.lot_id = ${lot.lot_id} AND b.plant_id = ${plantId} AND b.inventory_status_code <> 'IN_TRANSIT' AND b.available_qty > 0
       AND ((w.warehouse_type_code IN ('PRODUCT', ${IN_PROCESS_WAREHOUSE}) AND NOT w.is_defect)
            OR (${withDefect} AND (w.is_defect OR w.warehouse_type_code = 'REWORK')))
     GROUP BY l.location_id, w.warehouse_id
     ORDER BY l.location_code, l.location_id`;
  if (locations.length > 0) return { blocked: null, locations };
  const [{ moving }] = await db.$queryRaw<{ moving: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM inventory.inventory_balance
                    WHERE lot_id = ${lot.lot_id} AND inventory_status_code = 'IN_TRANSIT' AND on_hand_qty > 0) AS moving`;
  return { blocked: moving ? 'IN_TRANSIT' : 'NOT_IN_STOCK', locations };
}
