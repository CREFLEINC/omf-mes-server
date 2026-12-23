import { Prisma } from '@prisma/client';

type Reason =
  | { whereCode: 'OTHER_WAREHOUSE'; warehouseCode: string; warehouseName: string }
  | { whereCode: 'ISSUED'; goodsIssueNo: string; pickingOrderNo?: string }
  | { whereCode: 'NO_STOCK' };

export async function notInWarehouseReason(tx: Prisma.TransactionClient, warehouseId: bigint, lotId: bigint): Promise<Reason> {
  const [other] = await tx.$queryRaw<{ warehouseCode: string; warehouseName: string }[]>`
    SELECT w.warehouse_code AS "warehouseCode", w.warehouse_name AS "warehouseName"
    FROM inventory.inventory_balance b
    JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
    JOIN mdm.warehouse source ON source.plant_id = w.plant_id
    WHERE source.warehouse_id = ${warehouseId} AND w.warehouse_id <> source.warehouse_id
      AND b.lot_id = ${lotId} AND b.on_hand_qty > 0
    GROUP BY w.warehouse_id, w.warehouse_code, w.warehouse_name
    ORDER BY SUM(b.on_hand_qty) DESC, w.warehouse_code ASC
    LIMIT 1
  `;
  if (other) return { whereCode: 'OTHER_WAREHOUSE', ...other };

  const line = await tx.goods_issue_line.findFirst({
    where: { lot_id: lotId, goods_issue: { status_code: 'POSTED' } },
    orderBy: [{ goods_issue: { issued_at: 'desc' } }, { goods_issue_id: 'desc' }, { goods_issue_line_id: 'desc' }],
    select: {
      goods_issue: { select: { goods_issue_no: true } },
      picking_line: { select: { picking_order: { select: { picking_order_no: true } } } },
    },
  });
  if (!line) return { whereCode: 'NO_STOCK' };
  const pickingOrderNo = line.picking_line?.picking_order.picking_order_no;
  return {
    whereCode: 'ISSUED', goodsIssueNo: line.goods_issue.goods_issue_no,
    ...(pickingOrderNo === undefined ? {} : { pickingOrderNo }),
  };
}
