import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PickingHandoverNotifier } from '../picking';
import { transferCoverage } from './planned-stock';
import { openWholeLotPicking } from './whole-lot-picking';

const REGISTERED = 'REGISTERED';
const PICKING_CANCELLED = 'CANCELLED';
const SOURCE_MATERIAL_ISSUE_REQUEST = 'MATERIAL_ISSUE_REQUEST';
const ZERO = new Prisma.Decimal(0);

/**
 * 통째 요청에 열린 지시서가 없으면 한 장 낸다(품목 단위 피킹 1단계 ③ · 사용자 결정 2026-12-14) — 「요청 − 지금까지 집은 양 − 받은
 * 넘김·이관 예정으로 채워진 양」이 남은 품목이 있을 때. 머리만 낸다 — 재고가 없어도 낸다(`openWholeLotPicking`). 열린 지시서가 있으면
 * 그 지시서가 남은 양을 맡는다(품목 화면이 요청 줄에서 계산한다). 부르는 곳: 통째 지시서 완료 뒤 · 넘김 취소/이관 확정 뒤 · 보충 수령
 * (옛 요청 — 3단계 이전에 지시서 없이 남은 요청).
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
        source_warehouse: { select: { warehouse_id: true, is_active: true } },
        work_order: { select: { responsible_worker_id: true } },
        material_issue_request_line: {
          select: {
            material_issue_request_line_id: true, item_id: true, requested_qty: true,
            picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { picked_qty: true } },
          },
        },
      },
    });
    const source = request.source_warehouse;
    if (source === null || !source.is_active) return false;
    // 다른 W/O 가 라인에 남겨 넘긴 자재는 창고에서 다시 집지 않는다(W/O 자재 넘김 · 사용자 결정 2026-12-10).
    const covered = request.work_order_id === null ? new Map<bigint, Prisma.Decimal>() : await transferCoverage(tx, [request.work_order_id]);
    const itemIds = [...new Set(request.material_issue_request_line
      .filter((line) => line.requested_qty
        .minus(line.picking_line.reduce((sum, p) => sum.plus(p.picked_qty), ZERO))
        .minus(covered.get(line.material_issue_request_line_id) ?? ZERO).gt(0))
      .map((line) => line.item_id))];
    if (itemIds.length === 0) return false;
    await openWholeLotPicking(tx, this.pickingNotices, {
      pickingOrderNo, requestId, issueRequestNo: request.issue_request_no, warehouseId: source.warehouse_id, workOrderId: request.work_order_id,
      assignedWorkerId: request.work_order?.responsible_worker_id ?? null, itemIds,
    }, appUserId);
    return true;
  }
}
