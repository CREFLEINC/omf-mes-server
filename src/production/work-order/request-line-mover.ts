import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { lockOpenPickings } from '../../core/material-issue/picking-lock';
import { ACTIVE_REQUEST_STATUSES, availableQty, pairKey, transferCoverage } from '../../core/material-issue/planned-stock';
import { MaterialIssueReleaser } from '../../core/material-issue/release-request';
import { chooseReleaseSources } from '../../core/material-issue/release-source';
import { closePickings, finishPickings, recordRequestAudit, requestProgress, requestTransition } from '../../core/material-issue/request-lifecycle';
import { resolveCandidates } from '../../core/material-issue/source-warehouse';

type Tx = Prisma.TransactionClient;
type Request = Prisma.material_issue_requestGetPayload<object>;
export const RELEASED_WORK_ORDERS = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];
const WAITING = 'WAITING';

export interface MisplacedLine {
  workOrderId: bigint;
  requestId: bigint;
  requestLineId: bigint;
  toWarehouseId: bigint;
  /** 사람이 볼 이름 — W/O 번호 · 요청 번호 · 품목 코드 · 창고 코드. */
  workOrderNo: string;
  issueRequestNo: string;
  itemCode: string;
  qty: number;
  from: string;
  to: string;
}

/**
 * 배포된 W/O 의 출고 요청 줄 가운데 지금 규칙으로는 다른 생산 창고에서 나갈 것 — 담는 자재 유형(사용자 결정 2026-12-26)을 정하기 전에
 * 배포해 부자재가 원자재 생산 창고로 잡힌 줄이다. 아직 아무것도 안 한 줄만 본다 — 집었거나 나갔거나, 다른 W/O 에서 넘겨받았거나, 지금 창고에
 * 재고가 있으면 그대로 둔다.
 */
export async function misplacedLines(db: Tx, plantId: bigint, workOrderId?: bigint): Promise<MisplacedLine[]> {
  const candidates = await resolveCandidates(db, plantId);
  if (candidates.errors !== undefined) return [];
  const { warehouseIds } = candidates;
  const lines = await db.material_issue_request_line.findMany({
    where: {
      issued_qty: 0,
      picking_line: { none: {} },
      material_issue_request: {
        whole_lot: true, closed_at: null, status_code: { in: ACTIVE_REQUEST_STATUSES }, source_warehouse_id: { in: warehouseIds },
        work_order: {
          ...(workOrderId === undefined ? {} : { work_order_id: workOrderId }),
          status_code: { in: RELEASED_WORK_ORDERS }, production_plan: { production_order: { plant_id: plantId } },
        },
      },
    },
    include: { item: { select: { item_code: true } }, material_issue_request: { include: { work_order: { select: { work_order_no: true } } } } },
    orderBy: { material_issue_request_line_id: 'asc' },
  });
  if (lines.length === 0) return [];
  const itemIds = [...new Set(lines.map((line) => line.item_id))];
  const [covered, available, sources, warehouses] = await Promise.all([
    transferCoverage(db, [...new Set(lines.map((line) => line.material_issue_request.work_order_id as bigint))]),
    availableQty(db, warehouseIds, itemIds),
    chooseReleaseSources(db, { plantId, warehouseIds, itemIds }),
    db.warehouse.findMany({ where: { warehouse_id: { in: warehouseIds } }, select: { warehouse_id: true, warehouse_code: true } }),
  ]);
  const codeOf = new Map(warehouses.map((row) => [row.warehouse_id, row.warehouse_code]));
  return lines.flatMap((line) => {
    const request = line.material_issue_request;
    const from = request.source_warehouse_id as bigint;
    const to = sources.chosen.get(line.item_id);
    if (to === undefined || to === from) return [];
    if (covered.has(line.material_issue_request_line_id) || available.get(pairKey(from, line.item_id))?.gt(0)) return [];
    return [{
      workOrderId: request.work_order_id as bigint, requestId: line.material_issue_request_id, requestLineId: line.material_issue_request_line_id, toWarehouseId: to,
      workOrderNo: request.work_order?.work_order_no ?? '', issueRequestNo: request.issue_request_no, itemCode: line.item.item_code,
      qty: line.requested_qty.toNumber(), from: codeOf.get(from) as string, to: codeOf.get(to) as string,
    }];
  });
}

/**
 * 한 W/O 의 잘못 잡힌 줄을 맞는 창고의 새 요청으로 옮긴다. 배포된 요청에서 옮긴 것은 배포까지 한다(지시서가 나온다).
 * 옮긴 뒤 줄이 없는 요청은 취소하고, 남은 줄이 다 나간 요청은 출고 완료로 닫는다.
 * ⛔ 번호는 호출자가 트랜잭션 밖에서 옮길 창고 수만큼 받아 넘긴다.
 */
export async function moveMisplacedLines(
  tx: Tx,
  documentState: DocumentStateService,
  releaser: MaterialIssueReleaser,
  input: { plantId: bigint; workOrderId: bigint; requestNos: string[]; pickingNos: string[]; now: Date },
): Promise<MisplacedLine[]> {
  await tx.$queryRaw`SELECT 1 AS locked FROM production.work_order WHERE work_order_id = ${input.workOrderId} FOR UPDATE`;
  const open: Prisma.material_issue_requestWhereInput = {
    work_order_id: input.workOrderId, whole_lot: true, closed_at: null, status_code: { in: ACTIVE_REQUEST_STATUSES },
  };
  const ids = (await tx.material_issue_request.findMany({ where: open })).map((row) => row.material_issue_request_id);
  // 집기와 같은 순서로 잠근 뒤 다시 읽는다 — 그사이 집었으면 그 줄은 옮기지 않는다.
  await lockOpenPickings(tx, ids);
  await tx.$queryRaw`
    SELECT 1 AS locked FROM logistics.material_issue_request WHERE material_issue_request_id = ANY(${ids}::bigint[]) ORDER BY material_issue_request_id FOR UPDATE`;
  const [lines, requests] = [await misplacedLines(tx, input.plantId, input.workOrderId), await tx.material_issue_request.findMany({ where: open })];
  const originOf = (line: MisplacedLine) => requests.find((row) => row.material_issue_request_id === line.requestId) as Request;

  for (const [index, toWarehouseId] of [...new Set(lines.map((line) => line.toWarehouseId))].entries()) {
    const moving = lines.filter((line) => line.toWarehouseId === toWarehouseId);
    const requestId = await createTarget(tx, originOf(moving[0]), toWarehouseId, input.requestNos[index], input.now);
    for (const [offset, { requestLineId }] of moving.entries()) {
      await tx.material_issue_request_line.update({ where: { material_issue_request_line_id: requestLineId }, data: { material_issue_request_id: requestId, line_no: offset + 1 } });
    }
    if (moving.some((line) => originOf(line).status_code !== WAITING)) await releaser.release(tx, requestId, input.pickingNos[index], null, { now: input.now });
  }
  for (const { requestId, itemCode, from, to } of lines) {
    await recordRequestAudit(tx, { requestId, action: 'SOURCE_CHANGED', actorId: null, at: input.now, detail: { itemCode, before: from, after: to } });
  }
  for (const origin of requests.filter((row) => lines.some((line) => line.requestId === row.material_issue_request_id))) {
    await settleOrigin(tx, documentState, origin, input.now);
  }
  return lines;
}

async function createTarget(tx: Tx, origin: Request, warehouseId: bigint, requestNo: string | undefined, now: Date): Promise<bigint> {
  if (requestNo === undefined) throw new Error('그사이 옮길 창고가 늘었습니다. 다시 실행하세요.');
  const { material_issue_request_id: id } = await tx.material_issue_request.create({
    data: {
      issue_request_no: requestNo, work_order_id: origin.work_order_id, source_warehouse_id: warehouseId, issue_work_date: origin.issue_work_date,
      status_code: WAITING, whole_lot: true, requested_by: origin.requested_by, created_at: now, updated_at: now,
    },
    select: { material_issue_request_id: true },
  });
  await recordRequestAudit(tx, { requestId: id, action: 'CREATED', actorId: null, at: now });
  return id;
}

async function settleOrigin(tx: Tx, documentState: DocumentStateService, origin: Request, now: Date): Promise<void> {
  const requestId = origin.material_issue_request_id;
  const left = await tx.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId }, select: { requested_qty: true, issued_qty: true } });
  if (left.length === 0) {
    await closePickings(tx, documentState, requestId, null);
    await touch(tx, requestId, now, { status_code: requestTransition(documentState, 'material-issue-request-cancel', origin.status_code), cancelled_at: now });
    await recordRequestAudit(tx, { requestId, action: 'CANCELLED', actorId: null, at: now });
  } else if (left.every((line) => line.issued_qty.gte(line.requested_qty)) && origin.status_code !== WAITING && !(await requestProgress(tx, requestId)).inFlight) {
    await closePickings(tx, documentState, requestId, null);
    await finishPickings(tx, documentState, requestId, null);
    await touch(tx, requestId, now, { status_code: requestTransition(documentState, 'material-issue-request-issue', origin.status_code) });
  } else {
    await touch(tx, requestId, now);
  }
}

async function touch(tx: Tx, requestId: bigint, now: Date, data: Prisma.material_issue_requestUpdateInput = {}): Promise<void> {
  await tx.material_issue_request.update({ where: { material_issue_request_id: requestId }, data: { ...data, updated_at: now, version_no: { increment: 1 } } });
}
