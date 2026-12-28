import { WORK_ORDER_LOT_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';

/** 생산 LOT 을 발행한 W/O — POP 이 지금 W/O 와 견줘 「앞 W/O 가 채우다 만 LOT」인지 안다(사용자 결정 2026-12-29). */
export interface SourceWorkOrderView {
  workOrderId: number;
  workOrderNo: string;
  closed: boolean;
}

/** LOT 마다 발행한 W/O — W/O 가 만든 LOT 이 아니면 null 이다. */
export async function sourceWorkOrders(
  prisma: PrismaService, rows: readonly { source_type_code: string; source_id: bigint }[],
): Promise<(row: { source_type_code: string; source_id: bigint }) => SourceWorkOrderView | null> {
  const ids = [...new Set(rows.filter((row) => row.source_type_code === WORK_ORDER_LOT_SOURCE).map((row) => row.source_id))];
  const found = ids.length === 0 ? [] : await prisma.work_order.findMany({
    where: { work_order_id: { in: ids } }, select: { work_order_id: true, work_order_no: true, closed_at: true },
  });
  const byId = new Map(found.map((row) => [row.work_order_id, {
    workOrderId: Number(row.work_order_id), workOrderNo: row.work_order_no, closed: row.closed_at !== null,
  }]));
  return (row) => (row.source_type_code === WORK_ORDER_LOT_SOURCE ? byId.get(row.source_id) ?? null : null);
}
