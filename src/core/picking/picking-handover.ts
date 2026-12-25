import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { NotificationEmitter, formatEventTime } from '../notification';
import { WrittenPicking } from './picking-generation';

/**
 * T2 자재 출고 피킹 — 피킹 지시마다 한 건(omf-all-around#190 · research R-3). 공장 = 피킹 창고의 공장.
 * 출고요청이 생기는 두 자리(W/O 배포 · 추가 출고 요청)가 함께 부른다 — `writePicking` 과 같은 이유로 코어에 둔다.
 */
@Injectable()
export class PickingHandoverNotifier {
  constructor(private readonly emitter: NotificationEmitter) {}

  async notify(
    tx: Prisma.TransactionClient,
    pickings: readonly WrittenPicking[],
    source: { workOrderId: bigint | null; issueRequest?: { id: bigint; no: string }; zaloNotBefore?: Date },
  ): Promise<void> {
    // 창고 보충 요청(피처 004)은 W/O 가 없다 — 요청 축으로 한 번 알리고 W/O 자리에 요청 번호를 싣는다(research R-4).
    // 알림 유형은 그대로라 Zalo 템플릿 `wo_no` 칸에 요청 번호가 들어간다.
    const workOrderId = source.workOrderId;
    const guardKey =
      workOrderId !== null ? `MATERIAL_PICKING_REQUESTED ${workOrderId}` : `MATERIAL_PICKING_REQUESTED REQUEST ${source.issueRequest?.id}`;
    await this.emitter.guarded(tx, guardKey, async () => {
      if (pickings.length === 0) return;
      const [workOrder, request, warehouses, orders] = await Promise.all([
        workOrderId === null
          ? Promise.resolve({ work_order_no: source.issueRequest?.no })
          : tx.work_order.findUnique({ where: { work_order_id: workOrderId }, select: { work_order_no: true } }),
        source.issueRequest === undefined
          ? null
          : tx.material_issue_request.findUnique({ where: { material_issue_request_id: source.issueRequest.id }, select: { required_at: true, is_urgent: true } }),
        tx.warehouse.findMany({
          where: { warehouse_id: { in: pickings.map((p) => p.warehouseId) } },
          select: { warehouse_id: true, warehouse_name: true, plant_id: true },
        }),
        tx.picking_order.findMany({
          where: { picking_order_id: { in: pickings.map((p) => p.pickingOrderId) } },
          select: { picking_order_id: true, picking_order_no: true },
        }),
      ]);
      const warehouseOf = new Map(warehouses.map((w) => [w.warehouse_id, w]));
      const noOf = new Map(orders.map((o) => [o.picking_order_id, o.picking_order_no]));
      const occurredAt = new Date();
      for (const picking of pickings) {
        const warehouse = warehouseOf.get(picking.warehouseId);
        if (warehouse === undefined) continue;
        await this.emitter.emitHandover(tx, {
          alertTypeCode: 'MATERIAL_PICKING_REQUESTED',
          plantId: warehouse.plant_id,
          aggregateTypeCode: 'PICKING_ORDER',
          aggregateId: picking.pickingOrderId,
          occurredAt,
          values: {
            picking_no: noOf.get(picking.pickingOrderId),
            wo_no: workOrder?.work_order_no,
            item_count: picking.lineCount,
            warehouse: warehouse.warehouse_name,
            required_at: request?.required_at == null ? null : formatEventTime(request.required_at),
          },
          // 긴급 요청은 아침까지 미루지 않는다(사용자 결정 2026-12-26).
          ...(source.zaloNotBefore === undefined || request?.is_urgent === true ? {} : { zaloNotBefore: source.zaloNotBefore }),
        });
      }
    }, undefined);
  }
}
