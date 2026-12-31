import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { DocumentStateService } from '../document-state';
import { voidOpenCarts } from './picking-cart';
import { lockOpenPickings } from './picking-lock';
import { openQty, transferCoverage } from './planned-stock';
import { openPickedLines, releasePickedLines } from './whole-lot-picks';

/**
 * 출고 요청의 진행·피킹 닫기·이력(피처 003 · research R-2·R-11·R-12). 요청 화면의 수정·취소와 W/O 취소·마감이
 * 같은 규칙을 쓴다.
 */

const PICKING_STATUS = 'logistics.picking_order.status_code';
const REQUEST_STATUS = 'logistics.material_issue_request.status_code';
const PICKING_REGISTERED = 'REGISTERED';
const PICKING_CANCELLED = 'CANCELLED';
const SOURCE_MATERIAL_ISSUE_REQUEST = 'MATERIAL_ISSUE_REQUEST';
export const REQUEST_AUDIT_TARGET = 'MATERIAL_ISSUE_REQUEST';
const ZERO = new Prisma.Decimal(0);

/** 이력 사건 — 계약 `MaterialIssueRequestHistoryItem.eventCode`. 문장은 화면이 이 코드로 만든다. */
export type RequestAction =
  | 'CREATED'
  | 'RELEASED'
  | 'RELEASE_FAILED'
  | 'REVERTED_TO_WAITING'
  | 'ISSUE_DATE_CHANGED'
  | 'SOURCE_CHANGED'
  | 'DESTINATION_CHANGED'
  | 'QTY_CHANGED'
  | 'CANCELLED'
  | 'CLOSED'
  | 'PLANNED_OVERRIDE';

/** 계약 `detail` — 바뀐 값·품목·사유·오류. */
export interface RequestEventDetail {
  before?: unknown;
  after?: unknown;
  itemCode?: string;
  /** QTY_CHANGED — 상한에 걸려 줄인 양(부족)의 전·후. */
  shortageBefore?: number;
  shortageAfter?: number;
  reason?: string | null;
  errorText?: string;
}

export interface RequestProgress {
  /** 줄마다 집은 양(취소 안 된 피킹) · 기출고. */
  picked: Map<bigint, Prisma.Decimal>;
  issued: Map<bigint, Prisma.Decimal>;
  /** 집은 양 또는 기출고가 하나라도 있다(R-2). */
  started: boolean;
  /** 집었지만 아직 출고되지 않은 양이 있다 — 수량을 맞추면 그 LOT 이 갈 곳을 잃는다(FR-026). */
  inFlight: boolean;
}

export async function requestProgress(tx: Prisma.TransactionClient, requestId: bigint): Promise<RequestProgress> {
  const lines = await tx.material_issue_request_line.findMany({
    where: { material_issue_request_id: requestId },
    select: {
      material_issue_request_line_id: true,
      issued_qty: true,
      picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { picked_qty: true } },
    },
  });
  const picked = new Map<bigint, Prisma.Decimal>();
  const issued = new Map<bigint, Prisma.Decimal>();
  let started = false;
  let inFlight = false;
  for (const line of lines) {
    const sum = line.picking_line.reduce((acc, p) => acc.plus(p.picked_qty), ZERO);
    picked.set(line.material_issue_request_line_id, sum);
    issued.set(line.material_issue_request_line_id, line.issued_qty);
    if (sum.gt(0) || line.issued_qty.gt(0)) started = true;
    if (sum.gt(line.issued_qty)) inFlight = true;
  }
  return { picked, issued, started, inFlight };
}

/**
 * 요청의 열린 피킹 지시를 «더 집지 않게» 닫는다. 먼저 집었지만 출고 안 한 양의 집힘을 푼다(통째 요청 R-9 · 사용자 결정
 * 2026-12-21 — 예전엔 지금 규칙 요청은 그대로 두었다 · plan 확정 항목 4). 피킹 때 나눈 소포장은 합치지 않고 선반 재고로 남는다.
 * 그다음 집은 것이 없는 지시는 취소하고, 집은 지시는 집은 만큼으로 줄인다(집지 않은 줄은 지운다 — 출고 줄이 가리키지 않는다).
 * 집힌 채 닫히는 자리는 W/O 취소·마감뿐이다 — 요청 취소·잔량 마감·수정·계획 밀기는 집은 양이 있으면 먼저 막는다.
 */
export async function closePickings(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  requestId: bigint,
  appUserId: number | null,
): Promise<void> {
  await lockOpenPickings(tx, [requestId]);
  await releasePickedLines(tx, await openPickedLines(tx, requestId), { lenient: true });
  await voidOpenCarts(tx, requestId, appUserId);
  await trimPickings(tx, documentState, requestId, appUserId);
}

/** 집은 것이 없는 지시는 취소하고, 집은 지시는 집은 만큼으로 줄인다. 집힌 양은 그대로 둔다 — 부르는 쪽이 지시를 먼저 잠근다. */
async function trimPickings(tx: Prisma.TransactionClient, documentState: DocumentStateService, requestId: bigint, appUserId: number | null): Promise<void> {
  const orders = await tx.picking_order.findMany({
    where: { source_document_type_code: SOURCE_MATERIAL_ISSUE_REQUEST, source_document_id: requestId, status_code: PICKING_REGISTERED },
    select: { picking_order_id: true, status_code: true, picking_line: { select: { picking_line_id: true, picked_qty: true } } },
  });
  for (const order of orders) {
    if (order.picking_line.every((line) => line.picked_qty.lte(0))) {
      const transition = documentState.assertTransition(PICKING_STATUS, 'picking-cancel', order.status_code, HttpStatus.CONFLICT);
      await tx.picking_order.update({
        where: { picking_order_id: order.picking_order_id },
        data: { status_code: transition.to, updated_by: appUserId, version_no: { increment: 1 } },
      });
      continue;
    }
    const untouched = order.picking_line.filter((line) => line.picked_qty.lte(0)).map((line) => line.picking_line_id);
    if (untouched.length > 0) await tx.picking_line.deleteMany({ where: { picking_line_id: { in: untouched } } });
    for (const line of order.picking_line.filter((l) => l.picked_qty.gt(0))) {
      await tx.picking_line.update({ where: { picking_line_id: line.picking_line_id }, data: { planned_qty: line.picked_qty } });
    }
  }
}

/**
 * 받은 넘김으로 «다 채워진» 요청의 열린 피킹 지시 가운데 아무것도 집지 않은 것을 취소한다(W/O 자재 넘김 · 사용자 결정 2026-12-10).
 * 집은 것이 있는 지시는 그대로 둔다 — 이미 집었거나 출고한 양은 되돌리지 않는다. 요청은 닫지 않는다 — 넘김을 취소하면
 * 다시 집어야 한다(`MaterialIssueRepicker`). 줄 하나라도 더 나갈 양이 남았으면 지시를 건드리지 않는다.
 */
export async function cancelCoveredPickings(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  workOrderId: bigint,
  appUserId: number | null,
): Promise<void> {
  const requests = await tx.material_issue_request.findMany({
    where: { work_order_id: workOrderId, status_code: 'REGISTERED', closed_at: null },
    select: {
      material_issue_request_id: true,
      material_issue_request_line: {
        select: {
          material_issue_request_line_id: true, requested_qty: true,
          picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { picked_qty: true } },
        },
      },
    },
  });
  if (requests.length === 0) return;
  const covered = await transferCoverage(tx, [workOrderId]);
  if (covered.size === 0) return;
  for (const request of requests) {
    const lines = request.material_issue_request_line;
    const left = (line: (typeof lines)[number]) =>
      openQty(line.requested_qty, line.picking_line.reduce((sum, pick) => sum.plus(pick.picked_qty), ZERO)).minus(covered.get(line.material_issue_request_line_id) ?? ZERO);
    if (lines.length === 0 || lines.some((line) => left(line).gt(0))) continue;
    await cancelUnpickedPickings(tx, documentState, request.material_issue_request_id, appUserId);
  }
}

/** 요청의 열린 피킹 지시 가운데 아무것도 집지 않은 것을 취소한다. */
export async function cancelUnpickedPickings(
  tx: Prisma.TransactionClient, documentState: DocumentStateService, requestId: bigint, appUserId: number | null,
): Promise<void> {
  await lockOpenPickings(tx, [requestId]);
  const orders = await tx.picking_order.findMany({
    where: { source_document_type_code: SOURCE_MATERIAL_ISSUE_REQUEST, source_document_id: requestId, status_code: PICKING_REGISTERED },
    select: { picking_order_id: true, status_code: true, picking_line: { select: { picked_qty: true } } },
  });
  for (const order of orders.filter((row) => row.picking_line.every((line) => line.picked_qty.lte(0)))) {
    const transition = documentState.assertTransition(PICKING_STATUS, 'picking-cancel', order.status_code, HttpStatus.CONFLICT);
    await tx.picking_order.update({
      where: { picking_order_id: order.picking_order_id },
      data: { status_code: transition.to, updated_by: appUserId, version_no: { increment: 1 } },
    });
  }
}

/** 열린 피킹 지시를 완료로 — 집은 만큼으로 줄였고 그만큼 출고됐을 때. 출고 전기가 닫는 것과 같은 전이다. */
export async function finishPickings(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  requestId: bigint,
  appUserId: number | null,
): Promise<void> {
  const orders = await tx.picking_order.findMany({
    where: { source_document_type_code: SOURCE_MATERIAL_ISSUE_REQUEST, source_document_id: requestId, status_code: PICKING_REGISTERED },
    select: { picking_order_id: true, status_code: true },
  });
  for (const order of orders) {
    const to = documentState.assertTransition(PICKING_STATUS, 'picking-issue', order.status_code, HttpStatus.CONFLICT).to;
    await tx.picking_order.update({ where: { picking_order_id: order.picking_order_id }, data: { status_code: to, updated_by: appUserId, version_no: { increment: 1 } } });
  }
}

/** 요청 상태를 전이표대로 옮긴다. */
export function requestTransition(documentState: DocumentStateService, action: string, from: string): string {
  return documentState.assertTransition(REQUEST_STATUS, action, from, HttpStatus.CONFLICT).to;
}

/** PDA 에서 한 일의 주체 — 계정이 없어 작업자와 단말로 남긴다(`performed_by` 는 계정만 가리킨다). */
export interface RequestAuditWorker {
  workerId: bigint;
  terminalId: bigint;
}

/**
 * 이력 한 줄 — `audit.audit_event`(target MATERIAL_ISSUE_REQUEST). 감사 유형 코드는 시스템 소유 5값이라 CREATE·UPDATE 만
 * 쓰고, 사건은 `after_value.eventCode`, 내용은 `after_value.detail` 에 둔다. 한 저장이 여러 칸을 바꾸면 칸마다 한 줄이다.
 */
export async function recordRequestAudit(
  tx: Prisma.TransactionClient,
  entry: { requestId: bigint; action: RequestAction; actorId: number | null; worker?: RequestAuditWorker; detail?: RequestEventDetail; at?: Date },
): Promise<void> {
  await tx.audit_event.create({
    data: {
      occurred_at: entry.at ?? new Date(),
      target_type_code: REQUEST_AUDIT_TARGET,
      target_id: entry.requestId,
      event_type_code: entry.action === 'CREATED' ? 'CREATE' : 'UPDATE',
      performed_by: entry.actorId === null ? null : BigInt(entry.actorId),
      terminal_id: entry.worker?.terminalId ?? null,
      after_value: {
        eventCode: entry.action,
        detail: entry.detail ?? {},
        ...(entry.worker === undefined ? {} : { workerId: entry.worker.workerId.toString() }),
      } as unknown as Prisma.InputJsonValue,
      reason: entry.detail?.reason ?? null,
    },
  });
}

/**
 * 창고 보충 요청 잔량 마감(피처 004 · research R-5). 일부만 출고된 요청의 나머지를 더 내보내지 않는다 — 상태는 그대로
 * 두고 `closed_at`·사유를 남겨 출고 예정에서 뺀다(W/O 취소·마감 닫기와 같은 방식). 남은 피킹 줄을 닫는다.
 * 부르는 쪽이 요청을 잠그고 보충·활성·판 번호를 본 뒤 부른다. 진행이 없으면 취소를 쓰고(409), 집었지만 출고하지
 * 않은 양이 있으면 먼저 출고한다(409 — 집은 자재를 반납하는 기능이 없다, plan 확인할 것 5).
 */
export async function closeRemaining(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  input: { requestId: bigint; reasonCode: string; remark: string | null; appUserId: number },
): Promise<void> {
  const progress = await requestProgress(tx, input.requestId);
  if (!progress.started) throw stateLocked('아직 피킹·출고가 시작되지 않았습니다. 요청 취소를 쓰세요.');
  if (progress.inFlight) throw stateLocked('집었지만 아직 출고하지 않은 자재가 있습니다. 집은 양을 먼저 출고하세요.');
  await closePickings(tx, documentState, input.requestId, input.appUserId);
  // 집은 양이 모두 출고됐으니 남은 지시는 더 집을 것이 없다 — 열어 두면 모바일 피킹 목록·작업 수에 남는다.
  await finishPickings(tx, documentState, input.requestId, input.appUserId);
  const now = new Date();
  const actor = BigInt(input.appUserId);
  await tx.material_issue_request.update({
    where: { material_issue_request_id: input.requestId },
    data: {
      closed_at: now,
      close_reason_code: 'REMAINDER_CLOSED',
      close_reason_detail_code: input.reasonCode,
      close_remark: input.remark,
      closed_by: actor,
      updated_at: now,
      updated_by: actor,
      version_no: { increment: 1 },
    },
  });
  await recordRequestAudit(tx, {
    requestId: input.requestId,
    action: 'CLOSED',
    actorId: input.appUserId,
    detail: { reason: input.reasonCode, ...(input.remark === null ? {} : { after: input.remark }) },
    at: now,
  });
}

function stateLocked(message: string): ContractException {
  return new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}

/**
 * W/O 취소·마감(FR-028 · research R-12) — 그 W/O 의 활성 새 규칙 요청을 정리한다. 진행 없음 → 취소(피킹 지시도),
 * 진행 있음 → `closed_at`·사유를 남기고(예정에서 빠짐) 더 집지 않게 피킹을 닫는다. 지금 방식 요청(출발 창고 없음)은
 * 건드리지 않는다(FR-009a · 문의 038).
 */
export async function settleWorkOrderRequests(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  input: { workOrderId: bigint; reason: 'WO_CANCELLED' | 'WO_CLOSED'; appUserId: number | null },
): Promise<void> {
  const open = await tx.material_issue_request.findMany({
    where: { work_order_id: input.workOrderId, source_warehouse_id: { not: null }, status_code: { in: ['WAITING', 'REGISTERED'] }, closed_at: null },
    select: { material_issue_request_id: true },
    orderBy: { material_issue_request_id: 'asc' },
  });
  if (open.length === 0) return;
  await lockOpenPickings(tx, open.map((row) => row.material_issue_request_id));
  // 러너·요청 화면과 같은 행을 다룬다 — 잠근 뒤 상태를 다시 읽는다.
  const requests = await tx.$queryRaw<{ id: bigint; status_code: string }[]>`
    SELECT material_issue_request_id AS id, status_code FROM logistics.material_issue_request
     WHERE material_issue_request_id = ANY(${open.map((row) => row.material_issue_request_id)}::bigint[])
       AND status_code IN ('WAITING', 'REGISTERED') AND closed_at IS NULL
     ORDER BY material_issue_request_id FOR UPDATE`;
  const now = new Date();
  for (const request of requests) {
    // 닫은 «뒤»의 진행 — 닫기가 집은 양을 되돌려 출고가 없으면 취소다(피처 021 R-9 · 사용자 결정 2026-12-21).
    await closePickings(tx, documentState, request.id, input.appUserId);
    const progress = await requestProgress(tx, request.id);
    const data: Prisma.material_issue_requestUpdateInput = progress.started
      ? { closed_at: now, close_reason_code: input.reason }
      : {
          status_code: requestTransition(documentState, 'material-issue-request-cancel', request.status_code),
          cancelled_at: now,
          cancelled_by: input.appUserId === null ? null : BigInt(input.appUserId),
        };
    await tx.material_issue_request.update({
      where: { material_issue_request_id: request.id },
      data: { ...data, updated_at: now, updated_by: input.appUserId === null ? null : BigInt(input.appUserId), version_no: { increment: 1 } },
    });
    await recordRequestAudit(tx, {
      requestId: request.id,
      action: progress.started ? 'CLOSED' : 'CANCELLED',
      actorId: input.appUserId,
      detail: { reason: input.reason },
      at: now,
    });
  }
}

/**
 * W/O 취소·마감 — 그 W/O 배포 때 자재창고에 낸 보충 요청(`demand_work_order_id`)을 정리한다. 아직 집지 않은 요청은 취소한다(사용자 결정 2026-12-21 · D7).
 * 집기 시작했거나 나간 요청은 취소면 그대로 두고, 마감이면 집지 않은 나머지만 닫는다(사용자 결정 2026-12-26). 집은 양은 되돌리지 않는다 —
 * 그대로 생산창고로 와 차감 창고 재고가 되어 다른 W/O 가 쓴다.
 * 취소한 요청의 품목을 돌려준다 — 봉지·대차로 올린 양이 다른 W/O 를 덮고 있었을 수 있어, 부르는 쪽이 그 부족분을 다시 요청한다(#538).
 */
export async function settleDemandRequests(
  tx: Prisma.TransactionClient,
  documentState: DocumentStateService,
  input: { workOrderId: bigint; reason: 'WO_CANCELLED' | 'WO_CLOSED'; appUserId: number | null },
): Promise<bigint[]> {
  const open = await tx.material_issue_request.findMany({
    where: { demand_work_order_id: input.workOrderId, status_code: { in: ['WAITING', 'REGISTERED'] }, closed_at: null },
    select: { material_issue_request_id: true, material_issue_request_line: { select: { item_id: true } } },
  });
  if (open.length === 0) return [];
  await lockOpenPickings(tx, open.map((row) => row.material_issue_request_id));
  // 피킹·러너와 같은 행을 다룬다 — 잠근 뒤 상태를 다시 읽는다.
  const requests = await tx.$queryRaw<{ id: bigint; status_code: string }[]>`
    SELECT material_issue_request_id AS id, status_code FROM logistics.material_issue_request
     WHERE material_issue_request_id = ANY(${open.map((row) => row.material_issue_request_id)}::bigint[])
       AND status_code IN ('WAITING', 'REGISTERED') AND closed_at IS NULL
     ORDER BY material_issue_request_id FOR UPDATE`;
  const now = new Date();
  const actor = input.appUserId === null ? null : BigInt(input.appUserId);
  const cancelled = new Set<bigint>();
  for (const request of requests) {
    const progress = await requestProgress(tx, request.id);
    if (progress.started && input.reason === 'WO_CANCELLED') continue;
    if (progress.started) {
      await trimPickings(tx, documentState, request.id, input.appUserId);
      // 집은 양이 모두 나갔으면 지시서를 닫아 줄 출고가 더 없다 — 남았으면 그 출고가 닫는다.
      if (!progress.inFlight) await finishPickings(tx, documentState, request.id, input.appUserId);
    } else {
      await closePickings(tx, documentState, request.id, input.appUserId);
      cancelled.add(request.id);
    }
    await tx.material_issue_request.update({
      where: { material_issue_request_id: request.id },
      data: {
        ...(progress.started
          ? { closed_at: now, close_reason_code: input.reason }
          : { status_code: requestTransition(documentState, 'material-issue-request-cancel', request.status_code), cancelled_at: now, cancelled_by: actor }),
        updated_at: now, updated_by: actor, version_no: { increment: 1 },
      },
    });
    await recordRequestAudit(tx, {
      requestId: request.id, action: progress.started ? 'CLOSED' : 'CANCELLED', actorId: input.appUserId, detail: { reason: input.reason }, at: now,
    });
  }
  return [...new Set(open.filter((row) => cancelled.has(row.material_issue_request_id)).flatMap((row) => row.material_issue_request_line.map((line) => line.item_id)))];
}
