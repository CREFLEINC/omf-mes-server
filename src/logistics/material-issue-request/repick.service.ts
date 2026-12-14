import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { MaterialIssueRepicker } from '../../core/material-issue/repick';
import { notifyIfStocked } from '../../core/material-issue/whole-lot-picking';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier } from '../../core/picking';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 통째 요청의 열린 지시서를 챙긴다(품목 단위 피킹 1단계 ③) — 부르는 곳은 둘이다.
 * - 창고 보충 수령(웹·모바일 같은 함수): 그 생산 창고에서 받은 품목을 덜 나간 배포 요청 · 출고 작업일 이른 것부터. 열린 지시서가 있으면
 *   새로 내지 않고 담당에게 알린다(지시서마다 한 번 — 재고 없이 낸 지시서가 여기서 처음 알려진다). 없으면(옛 요청) 한 장 낸다.
 * - 통째 지시서 출고 완료: 그 요청 하나 — 남은 양이 있으면 재고와 상관없이 다음 지시서를 낸다.
 *
 * 수령·완료는 이미 끝난 뒤라 여기서 실패해도 되돌리지 않는다 — 로그만 남기고 다음 계기에 다시 본다.
 * 요청마다 자기 트랜잭션이다(채번이 트랜잭션 밖이어야 한다).
 */
@Injectable()
export class RepickService {
  private readonly logger = new Logger(RepickService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly repicker: MaterialIssueRepicker,
    private readonly pickingNotices: PickingHandoverNotifier,
  ) {}

  async afterArrival(input: { destinationLocationId: bigint; itemIds: bigint[]; businessDate: string; appUserId: number | null }): Promise<void> {
    if (input.itemIds.length === 0) return;
    const location = await this.prisma.location.findUnique({
      where: { location_id: input.destinationLocationId },
      select: { warehouse: { select: { warehouse_id: true, warehouse_type_code: true } } },
    });
    if (location?.warehouse.warehouse_type_code !== PRODUCTION_WAREHOUSE) return;
    const rows = await this.prisma.$queryRaw<{ id: bigint; no: string; work_order_id: bigint; order_id: bigint | null; item_ids: bigint[] }[]>`
      SELECT r.material_issue_request_id AS id, r.issue_request_no AS no, r.work_order_id,
             (SELECT min(po.picking_order_id) FROM logistics.picking_order po
               WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'
                 AND po.source_document_id = r.material_issue_request_id AND po.status_code = 'REGISTERED') AS order_id,
             ARRAY(SELECT DISTINCT l.item_id FROM logistics.material_issue_request_line l
                    WHERE l.material_issue_request_id = r.material_issue_request_id
                      AND l.item_id = ANY(${input.itemIds}::bigint[]) AND l.issued_qty < l.requested_qty) AS item_ids
        FROM logistics.material_issue_request r
       WHERE r.source_warehouse_id = ${location.warehouse.warehouse_id}
         AND r.status_code = 'REGISTERED' AND r.closed_at IS NULL AND r.whole_lot AND r.work_order_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM logistics.material_issue_request_line l
                      WHERE l.material_issue_request_id = r.material_issue_request_id
                        AND l.item_id = ANY(${input.itemIds}::bigint[]) AND l.issued_qty < l.requested_qty)
       ORDER BY r.issue_work_date NULLS FIRST, r.material_issue_request_id`;
    const warehouseId = location.warehouse.warehouse_id;
    for (const row of rows) {
      if (row.order_id === null) {
        await this.repickOne(row.id, input.businessDate, input.appUserId);
        continue;
      }
      const orderId = row.order_id;
      await this.prisma.$transaction((tx: Prisma.TransactionClient) => notifyIfStocked(tx, this.pickingNotices, { pickingOrderId: orderId, warehouseId }, {
        requestId: row.id, issueRequestNo: row.no, workOrderId: row.work_order_id, itemIds: row.item_ids,
      })).catch((error: unknown) => this.logger.warn(`피킹 알림 실패(요청 ${row.id}) — ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  async afterCompletion(input: { requestId: bigint; businessDate: string; appUserId: number | null }): Promise<void> {
    await this.repickOne(input.requestId, input.businessDate, input.appUserId);
  }

  private async repickOne(requestId: bigint, businessDate: string, appUserId: number | null): Promise<void> {
    try {
      const request = await this.prisma.material_issue_request.findUnique({
        where: { material_issue_request_id: requestId },
        select: {
          status_code: true, closed_at: true, whole_lot: true, source_warehouse: { select: { plant_id: true } },
          material_issue_request_line: { select: { requested_qty: true, issued_qty: true } },
        },
      });
      // 번호를 받기 전에 걸러 결번을 줄인다 — 다 나간 요청(완료 뒤 닫힘)은 볼 것이 없다.
      if (request?.source_warehouse == null || request.status_code !== 'REGISTERED' || request.closed_at !== null || !request.whole_lot) return;
      if (!request.material_issue_request_line.some((line) => line.issued_qty.lt(line.requested_qty))) return;
      const no = await this.numbering.next('PICKING_ORDER', request.source_warehouse.plant_id, businessDate);
      await this.prisma.$transaction((tx: Prisma.TransactionClient) => this.repicker.repick(tx, requestId, no, appUserId));
    } catch (error) {
      this.logger.warn(`피킹 다시 내기 실패(요청 ${requestId}) — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
