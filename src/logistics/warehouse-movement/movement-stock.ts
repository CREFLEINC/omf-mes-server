import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { MovementRange } from './movement-lines';

/** 계약 `WarehouseMovementStock` — 생산 창고 쪽 재고 흐름. 수량은 품목 기본단위. */
export interface MovementStock {
  openingQty: number;
  receivedQty: number;
  productionIssuedQty: number;
  returnedQty: number;
  otherQty: number;
  calculatedQty: number;
  systemQty: number;
  differenceQty: number;
  inTransitQty: number;
}

type Sums = Record<'opening' | 'received' | 'production_issued' | 'returned' | 'other' | 'system' | 'in_transit', Prisma.Decimal | null>;

/**
 * 생산 창고(비우면 공장의 모든 생산 창고) 재고 흐름(B2 · 사용자 결정 2026-12-21). 원장 줄마다 생산 창고 쪽 증감(이동 중 뺌)을
 * 거래 유형과 맞은편 창고로 나눈다 — 수령(생산창고 입고 · 자재 창고가 보낸 재고 이동의 도착 · 적용 전 출고의 자재 창고 → 생산 창고),
 * 현장 출고(그 밖의 출고), 반납(자재 창고로 보낸 재고 이동), 기타(나머지). 되돌린 원장은 원 거래와 같은 유형이라 같은 칸에서 빠진다.
 * 생산 창고끼리 옮긴 줄은 들고 나는 양이 한 줄에서 지워진다. 시작 재고는 dateFrom 전날까지 원장으로 센다.
 */
export async function movementStock(prisma: PrismaService, range: MovementRange, itemId: bigint): Promise<MovementStock> {
  const production = range.productionWarehouseId === undefined ? null : BigInt(range.productionWarehouseId);
  const [sums] = await prisma.$queryRaw<Sums[]>`
    WITH wh AS (
      SELECT warehouse_id FROM mdm.warehouse
       WHERE plant_id = ${BigInt(range.plantId)} AND warehouse_type_code = 'PRODUCTION'
         AND (${production}::bigint IS NULL OR warehouse_id = ${production})
    ), arrived AS (
      -- 자재 창고가 보낸 재고 이동의 도착 원장 줄 — 두 끝이 다 받는 창고라 보낸 창고를 전표에서 읽는다.
      -- 적치 원장도 출처가 STOCK_TRANSFER 인데 그 출처 번호는 적치 지시라, 출처 번호로 전표를 찾으면 남의 전표가 붙는다.
      SELECT stl.receipt_transaction_line_id
        FROM logistics.stock_transfer_line stl
        JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id
        JOIN mdm.warehouse sender ON sender.warehouse_id = st.from_warehouse_id AND sender.warehouse_type_code = 'MATERIAL'
       WHERE stl.item_id = ${itemId} AND stl.receipt_transaction_line_id IS NOT NULL
    ), moves AS (
      SELECT l.business_date,
             CASE WHEN t.transaction_type_code = 'SHOPFLOOR_RECEIPT' THEN 'RECEIVED'
                  WHEN t.transaction_type_code = 'GOODS_ISSUE' AND across.warehouse_type_code = 'MATERIAL' THEN 'RECEIVED'
                  WHEN t.transaction_type_code = 'GOODS_ISSUE' THEN 'PRODUCTION_ISSUED'
                  WHEN arrived.receipt_transaction_line_id IS NOT NULL THEN 'RECEIVED'
                  WHEN t.transaction_type_code = 'STOCK_TRANSFER' AND across.warehouse_type_code = 'MATERIAL' THEN 'RETURNED'
                  ELSE 'OTHER' END AS kind,
             CASE WHEN tin.warehouse_id IS NOT NULL AND l.to_inventory_status_code <> 'IN_TRANSIT' THEN l.qty ELSE 0 END
           - CASE WHEN fin.warehouse_id IS NOT NULL AND l.from_inventory_status_code <> 'IN_TRANSIT' THEN l.qty ELSE 0 END AS delta
        FROM inventory.inventory_transaction_line l
        JOIN inventory.inventory_transaction t
          ON t.inventory_transaction_id = l.inventory_transaction_id AND t.business_date = l.business_date
        LEFT JOIN wh fin ON fin.warehouse_id = l.from_warehouse_id
        LEFT JOIN wh tin ON tin.warehouse_id = l.to_warehouse_id
        -- 맞은편 창고 — 들어온 줄은 보낸 창고, 나간 줄은 받은 창고.
        LEFT JOIN mdm.warehouse across ON across.warehouse_id = CASE WHEN tin.warehouse_id IS NOT NULL THEN l.from_warehouse_id ELSE l.to_warehouse_id END
        LEFT JOIN arrived ON arrived.receipt_transaction_line_id = l.inventory_transaction_line_id
       WHERE l.item_id = ${itemId} AND l.business_date <= ${range.dateTo}::date
         AND (fin.warehouse_id IS NOT NULL OR tin.warehouse_id IS NOT NULL)
    ), held AS (
      SELECT SUM(b.on_hand_qty) FILTER (WHERE b.inventory_status_code <> 'IN_TRANSIT') AS system,
             SUM(b.on_hand_qty) FILTER (WHERE b.inventory_status_code = 'IN_TRANSIT') AS in_transit
        FROM inventory.inventory_balance b JOIN wh ON wh.warehouse_id = b.warehouse_id
       WHERE b.item_id = ${itemId}
    )
    SELECT SUM(m.delta) FILTER (WHERE m.business_date < ${range.dateFrom}::date) AS opening,
           SUM(m.delta) FILTER (WHERE m.business_date >= ${range.dateFrom}::date AND m.kind = 'RECEIVED') AS received,
           -SUM(m.delta) FILTER (WHERE m.business_date >= ${range.dateFrom}::date AND m.kind = 'PRODUCTION_ISSUED') AS production_issued,
           -SUM(m.delta) FILTER (WHERE m.business_date >= ${range.dateFrom}::date AND m.kind = 'RETURNED') AS returned,
           SUM(m.delta) FILTER (WHERE m.business_date >= ${range.dateFrom}::date AND m.kind = 'OTHER') AS other,
           (SELECT system FROM held) AS system, (SELECT in_transit FROM held) AS in_transit
      FROM moves m`;
  // 소수 수량을 그대로 더하고 뺀다 — 부동소수로 셈하면 0.1 + 0.2 가 맞지 않는다.
  const d = (key: keyof Sums) => new Prisma.Decimal(sums?.[key] ?? 0);
  const calculated = d('opening').plus(d('received')).minus(d('production_issued')).minus(d('returned')).plus(d('other'));
  return {
    openingQty: d('opening').toNumber(),
    receivedQty: d('received').toNumber(),
    productionIssuedQty: d('production_issued').toNumber(),
    returnedQty: d('returned').toNumber(),
    otherQty: d('other').toNumber(),
    calculatedQty: calculated.toNumber(),
    systemQty: d('system').toNumber(),
    differenceQty: d('system').minus(calculated).toNumber(),
    inTransitQty: d('in_transit').toNumber(),
  };
}
