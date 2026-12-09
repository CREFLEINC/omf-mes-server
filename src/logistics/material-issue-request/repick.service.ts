import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { MaterialIssueRepicker } from '../../core/material-issue/repick';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 재고가 생산 창고에 들어오면 피킹 지시를 다시 낸다(W/O 배포 자재 부족 개편 ⑤) — 부르는 곳은 둘이다.
 * - 창고 보충 수령(웹·모바일 같은 함수): 그 생산 창고에서 받은 품목을 덜 집은 배포 요청 · 출고 작업일 이른 것부터
 * - 통째 지시서 출고 완료: 그 요청 하나(완료 전 들어온 재고를 놓치지 않게)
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
  ) {}

  async afterArrival(input: { destinationLocationId: bigint; itemIds: bigint[]; businessDate: string; appUserId: number | null }): Promise<void> {
    if (input.itemIds.length === 0) return;
    const location = await this.prisma.location.findUnique({
      where: { location_id: input.destinationLocationId },
      select: { warehouse: { select: { warehouse_id: true, warehouse_type_code: true } } },
    });
    if (location?.warehouse.warehouse_type_code !== PRODUCTION_WAREHOUSE) return;
    const rows = await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT r.material_issue_request_id AS id
        FROM logistics.material_issue_request r
       WHERE r.source_warehouse_id = ${location.warehouse.warehouse_id}
         AND r.status_code = 'REGISTERED' AND r.closed_at IS NULL AND r.whole_lot AND r.work_order_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM logistics.material_issue_request_line l
                      WHERE l.material_issue_request_id = r.material_issue_request_id
                        AND l.item_id = ANY(${input.itemIds}::bigint[]) AND l.issued_qty < l.requested_qty)
         AND NOT EXISTS (SELECT 1 FROM logistics.picking_order po
                          WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'
                            AND po.source_document_id = r.material_issue_request_id AND po.status_code = 'REGISTERED')
       ORDER BY r.issue_work_date NULLS FIRST, r.material_issue_request_id`;
    for (const row of rows) await this.repickOne(row.id, input.businessDate, input.appUserId);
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
