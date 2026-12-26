import { Prisma } from '@prisma/client';

import { countedConsumption } from '../../core/lot/counted-consumption';
import { WorkOrderIssueLine, byWorkOrder, workOrderIs } from '../../core/material-issue/work-order-issues';
import { IN_PROCESS_INPUT_TRANSACTION } from '../material-consumption/in-process-input';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * 그 W/O 가 재공에서 바로 투입받은 줄 — 최종 마감이 «이 W/O 로 나간 양»으로 센다(사용자 결정 2026-12-08). 출고 전표는 없지만
 * 투입 스캔이 그만큼 재공 재고를 뺐으므로 W/O 귀속 출고와 같은 자리에 선다: 실제 소모의 출고량이고 계보의 재료다.
 * 취소된 투입은 빠진다(재고도 재공으로 돌아갔다). 수량은 LOT 단위다 — 재공 투입은 LOT 단위로만 받는다.
 * ⛔ 투입 스캔의 출고 귀속 판정(`workOrderIssueLines`)에는 넣지 않는다 — 넣으면 같은 LOT 의 다음 투입이 재공을 빼지 않는다.
 */
export async function inProcessInputLines(db: Db, workOrderId: bigint): Promise<WorkOrderIssueLine[]> {
  return (await inProcessInputLinesMany(db, [workOrderId])).get(workOrderId) ?? [];
}

/** `inProcessInputLines` 를 여러 W/O 에 한 번에 — 재공 투입이 없는 W/O 는 빠진다. */
export async function inProcessInputLinesMany(db: Db, workOrderIds: readonly bigint[]): Promise<Map<bigint, WorkOrderIssueLine[]>> {
  const rows = await db.$queryRaw<{
    work_order_id: bigint; id: bigint; item_id: bigint; lot_id: bigint; lot_no: string; lot_uom_id: bigint; lot_type_code: string; qty: Prisma.Decimal; at: Date;
  }[]>`
    SELECT mc.work_order_id, mc.material_consumption_id AS id, mc.item_id, mc.lot_id, l.lot_no, l.uom_id AS lot_uom_id, l.lot_type_code, mc.input_qty AS qty,
           mc.occurred_at AS at
      FROM production.material_consumption mc
      JOIN trace.lot l ON l.lot_id = mc.lot_id
     WHERE ${workOrderIs(Prisma.sql`mc.work_order_id`, workOrderIds)}
       AND ${countedConsumption('mc')}
       AND EXISTS (SELECT 1 FROM inventory.inventory_transaction t
                    WHERE t.source_document_type_code = 'MATERIAL_CONSUMPTION' AND t.source_document_id = mc.material_consumption_id
                      AND t.transaction_type_code = ${IN_PROCESS_INPUT_TRANSACTION})
     ORDER BY mc.occurred_at, mc.material_consumption_id`;
  return byWorkOrder(rows, (row) => ({
    goodsIssueLineId: row.id, itemId: row.item_id, lotId: row.lot_id, lotNo: row.lot_no, lotUomId: row.lot_uom_id, lotTypeCode: row.lot_type_code,
    qty: new Prisma.Decimal(row.qty), uomId: row.lot_uom_id, issuedAt: row.at,
  }));
}
