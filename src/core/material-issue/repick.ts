import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PickingHandoverNotifier, allocateStock, writePicking } from '../picking';
import { transferCoverage } from './planned-stock';

const REGISTERED = 'REGISTERED';
const PICKING_CANCELLED = 'CANCELLED';
const SOURCE_MATERIAL_ISSUE_REQUEST = 'MATERIAL_ISSUE_REQUEST';
const ZERO = new Prisma.Decimal(0);

/**
 * 생산 창고에 재고가 들어온 뒤 피킹 지시를 한 장 더 낸다(W/O 배포 자재 부족 개편 ⑤ · 사용자 결정 2026-12-09).
 *
 * 요청은 소요 전량이라 배포 때 생산 창고에 있던 만큼만 첫 지시에 담긴다. 그 지시가 끝난 뒤 보충이 들어오면 남은 양을
 * 집을 지시가 없다 — 그래서 열린 지시가 없을 때만 「요청 − 지금까지 집은 양 − 받은 넘김으로 채워진 양」으로 새 지시를 낸다. 열린 지시가 있으면
 * 그 지시가 끝난 뒤 다시 본다(통째 지시서 완료가 부른다). 집을 LOT 이 없으면 아무것도 쓰지 않는다.
 *
 * ⛔ 채번은 하지 않는다 — 호출자가 트랜잭션 밖에서 받아 넘긴다. 못 쓴 번호는 결번이다.
 */
@Injectable()
export class MaterialIssueRepicker {
  constructor(private readonly pickingNotices: PickingHandoverNotifier) {}

  /** 새 지시를 냈으면 참. */
  async repick(tx: Prisma.TransactionClient, requestId: bigint, pickingOrderNo: string, appUserId: number | null): Promise<boolean> {
    const [locked] = await tx.$queryRaw<{ status_code: string; closed_at: Date | null; whole_lot: boolean }[]>`
      SELECT status_code, closed_at, whole_lot FROM logistics.material_issue_request
       WHERE material_issue_request_id = ${requestId} FOR UPDATE`;
    if (locked?.status_code !== REGISTERED || locked.closed_at !== null || !locked.whole_lot) return false;
    const open = await tx.picking_order.count({
      where: { source_document_type_code: SOURCE_MATERIAL_ISSUE_REQUEST, source_document_id: requestId, status_code: REGISTERED },
    });
    if (open > 0) return false;

    const request = await tx.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: requestId },
      select: {
        issue_request_no: true,
        work_order_id: true,
        source_warehouse: { select: { warehouse_id: true, plant_id: true, is_active: true } },
        work_order: { select: { responsible_worker_id: true } },
        material_issue_request_line: {
          select: {
            material_issue_request_line_id: true, line_no: true, item_id: true, uom_id: true, requested_qty: true,
            picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { picked_qty: true } },
          },
          orderBy: { line_no: 'asc' },
        },
      },
    });
    const source = request.source_warehouse;
    if (source === null || !source.is_active) return false;
    const lines = request.material_issue_request_line;
    // 다른 W/O 가 라인에 남겨 넘긴 자재는 창고에서 다시 집지 않는다(W/O 자재 넘김 · 사용자 결정 2026-12-10).
    const covered = request.work_order_id === null ? new Map<bigint, Prisma.Decimal>() : await transferCoverage(tx, [request.work_order_id]);
    const demands = lines
      .map((line) => ({
        line,
        rest: line.requested_qty.minus(line.picking_line.reduce((sum, p) => sum.plus(p.picked_qty), ZERO)).minus(covered.get(line.material_issue_request_line_id) ?? ZERO),
      }))
      .filter(({ rest }) => rest.gt(0))
      .map(({ line, rest }) => ({ lineNo: line.line_no, itemId: line.item_id, uomId: line.uom_id, qty: rest }));
    if (demands.length === 0) return false;

    const allocation = await allocateStock(tx, { plantId: source.plant_id, warehouseId: source.warehouse_id, wholeLot: true, demands });
    if (allocation.orders.length === 0) return false;
    const pickings = await writePicking(
      tx,
      { ...allocation, orderNos: [pickingOrderNo], assignedWorkerId: request.work_order?.responsible_worker_id ?? null },
      {
        materialIssueRequestId: requestId,
        issueRequestNo: request.issue_request_no,
        requestLineIds: new Map(lines.map((line) => [line.line_no, line.material_issue_request_line_id])),
        wholeLot: true,
      },
      appUserId,
    );
    await this.pickingNotices.notify(tx, pickings, {
      workOrderId: request.work_order_id,
      issueRequest: { id: requestId, no: request.issue_request_no },
      requiredAt: null,
    });
    return true;
  }
}
