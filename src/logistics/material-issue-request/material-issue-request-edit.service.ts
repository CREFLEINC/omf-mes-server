import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { DocumentStateService } from '../../core/document-state';
import { lockOpenPickings } from '../../core/material-issue/picking-lock';
import { availableQty, lockPairs, pairKey, plannedLines } from '../../core/material-issue/planned-stock';
import { resolveCandidates } from '../../core/material-issue/source-warehouse';
import { MaterialIssueReleaser } from '../../core/material-issue/release-request';
import { openWholeLotPicking } from '../../core/material-issue/whole-lot-picking';
import {
  REQUEST_AUDIT_TARGET,
  closePickings,
  closeRemaining,
  finishPickings,
  RequestAction,
  RequestAuditWorker,
  RequestEventDetail,
  recordRequestAudit,
  requestProgress,
  requestTransition,
} from '../../core/material-issue/request-lifecycle';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier, allocateStock, writePicking } from '../../core/picking';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { MaterialIssueRequestQueryService } from './material-issue-request-query.service';
import { MaterialIssueRequestDetail } from './material-issue-request-view';

/** 계약 `MaterialIssueRequestUpdate`. */
export interface MaterialIssueRequestUpdate {
  versionNo: number;
  issueWorkDate?: string;
  sourceWarehouseId?: number;
  destinationLocationId?: number;
  lines?: { materialIssueRequestLineId: number; requestedQty: number }[];
  acknowledgeHoliday?: boolean;
}

/** 계약 `MaterialIssueCloseRemaining`(피처 004). */
export interface MaterialIssueCloseRemaining {
  versionNo: number;
  reasonCode: string;
  remark?: string | null;
}

export interface MaterialIssueRequestCancel {
  versionNo: number;
  reason?: string | null;
}

/** 취소하는 주체 — 관리웹 계정(화면 권한을 본다) 또는 생산 창고 PDA 의 작업자(사용자 결정 2026-12-25). */
export type RequestCancelActor =
  | { appUserId: number; permissions: readonly string[]; worker?: never }
  | { worker: RequestAuditWorker; appUserId?: never; permissions?: never };

/** 계약 `MaterialIssueRequestHistoryItem` — 문장은 화면이 `eventCode` 로 만든다. */
export interface HistoryItem {
  occurredAt: string;
  actorName: string | null;
  eventCode: string;
  detail: RequestEventDetail;
}

type Event = { action: RequestAction; detail: RequestEventDetail };

const OPEN = ['WAITING', 'REGISTERED'];
const REPLENISHMENT = 'REPLENISHMENT';
const ZERO = new Prisma.Decimal(0);

type Locked = Prisma.material_issue_requestGetPayload<{
  include: {
    material_issue_request_line: { include: { item: { select: { item_code: true } } } };
    source_warehouse: { select: { plant: { select: { plant_id: true; timezone_code: true } } } };
  };
}>;

/**
 * 출고 요청 수정·취소·이력(W-02-11 · 피처 003 · research R-11). 생산 창고 규칙으로 만든 요청만 고친다.
 *
 * 피킹 전 변경은 「피킹 지시를 닫고 대기로 되돌린 뒤, 출고 작업일이 오늘 이하면 다시 배포」로 통일한다 — 피킹 줄을
 * 부분 수정하지 않는다. 진행이 있으면 수량만, 기출고 이상으로, 집었지만 출고하지 않은 양이 없을 때만 고친다.
 */
@Injectable()
export class MaterialIssueRequestEditService {
  private readonly releaser: MaterialIssueReleaser;

  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
    private readonly numbering: NumberingService,
    private readonly pickingNotices: PickingHandoverNotifier,
    private readonly queries: MaterialIssueRequestQueryService,
  ) {
    this.releaser = new MaterialIssueReleaser(documentState, pickingNotices);
  }

  async update(id: number, body: MaterialIssueRequestUpdate, appUserId: number): Promise<MaterialIssueRequestDetail> {
    const head = await this.head(id);
    // 창고 보충 요청(피처 004)은 수정이 없다 — 취소하고 다시 요청한다(research R-5).
    if (head.requestTypeCode === REPLENISHMENT) throw locked('창고 보충 요청은 고칠 수 없습니다. 취소하고 다시 요청하세요.');
    // 다시 배포·다시 배정할 수 있으니 피킹 번호를 tx 밖에서 하나 받아 둔다 — 안 쓰면 결번이다.
    const pickingOrderNo = await this.numbering.next('PICKING_ORDER', head.plantId, head.today);
    await this.prisma.$transaction(async (tx) => {
      const request = await this.lock(tx, id, body.versionNo);
      const progress = await requestProgress(tx, request.material_issue_request_id);
      if (progress.started) {
        await this.updateStarted(tx, request, body, progress, pickingOrderNo, appUserId);
      } else {
        await this.updateWaiting(tx, request, body, head, pickingOrderNo, appUserId);
      }
    });
    return this.queries.get(id);
  }

  async cancel(id: number, body: MaterialIssueRequestCancel, actor: RequestCancelActor): Promise<MaterialIssueRequestDetail> {
    const head = await this.head(id);
    // PDA 는 화면 권한이 없다 — 어느 요청을 취소할 수 있는지는 단말 범위가 이미 골랐다.
    if (actor.worker === undefined) assertScreenOf(head.requestTypeCode, actor.permissions);
    const appUserId = actor.appUserId ?? null;
    await this.prisma.$transaction(async (tx) => {
      const request = await this.lock(tx, id, body.versionNo);
      const progress = await requestProgress(tx, request.material_issue_request_id);
      // 통째 요청(피처 021 R-9)은 집기만 했으면 취소된다 — 닫기가 집은 양을 되돌린다. 출고가 있으면 막는다.
      if (request.whole_lot ? [...progress.issued.values()].some((qty) => qty.gt(0)) : progress.started) {
        // 창고 보충 요청은 나머지를 잔량 마감으로 닫는다(피처 004 · US3-3).
        throw locked(
          actor.worker !== undefined
            ? '자재 창고가 피킹을 시작한 요청은 취소할 수 없습니다.'
            : head.requestTypeCode === REPLENISHMENT
              ? '피킹·출고가 시작된 요청은 취소할 수 없습니다. 잔량 마감을 쓰세요.'
              : '피킹·출고가 시작된 요청은 취소할 수 없습니다.',
        );
      }
      await closePickings(tx, this.documentState, request.material_issue_request_id, appUserId);
      const now = new Date();
      await tx.material_issue_request.update({
        where: { material_issue_request_id: request.material_issue_request_id },
        data: {
          status_code: requestTransition(this.documentState, 'material-issue-request-cancel', request.status_code),
          cancelled_at: now,
          cancelled_by: appUserId,
          cancelled_worker_id: actor.worker?.workerId ?? null,
          updated_at: now,
          updated_by: appUserId,
          version_no: { increment: 1 },
        },
      });
      await recordRequestAudit(tx, {
        requestId: request.material_issue_request_id,
        action: 'CANCELLED',
        actorId: appUserId,
        worker: actor.worker,
        detail: { reason: body.reason ?? null },
        at: now,
      });
    });
    return this.queries.get(id);
  }

  /** 창고 보충 요청 잔량 마감(W-02-12 · 피처 004 · research R-5). 응답은 요청 하나(계약 `MaterialIssueRequest`). */
  async closeRemaining(id: number, body: MaterialIssueCloseRemaining, appUserId: number): Promise<MaterialIssueRequestDetail['materialIssueRequest']> {
    const head = await this.head(id);
    if (head.requestTypeCode !== REPLENISHMENT) throw locked('잔량 마감은 창고 보충 요청만 합니다.');
    const reason = await this.prisma.code_value.findFirst({
      where: { code: body.reasonCode, is_active: true, code_group: { group_code: 'REPLENISHMENT_CLOSE_REASON' } },
      select: { code: true },
    });
    if (reason === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('reasonCode', ERROR_CODE.INVALID, '잔량 마감 사유 코드가 아닙니다.')]);
    }
    await this.prisma.$transaction(async (tx) => {
      const request = await this.lock(tx, id, body.versionNo);
      await closeRemaining(tx, this.documentState, {
        requestId: request.material_issue_request_id,
        reasonCode: body.reasonCode,
        remark: body.remark?.trim() || null,
        appUserId,
      });
    });
    return (await this.queries.get(id)).materialIssueRequest;
  }

  async history(id: number, permissions: readonly string[]): Promise<{ items: HistoryItem[] }> {
    const request = await this.prisma.material_issue_request.findUnique({ where: { material_issue_request_id: id }, select: { request_type_code: true } });
    if (request === null) throw new NotFoundException('없는 출고 요청입니다.');
    assertScreenOf(request.request_type_code, permissions);
    const rows = await this.prisma.audit_event.findMany({
      where: { target_type_code: REQUEST_AUDIT_TARGET, target_id: BigInt(id) },
      orderBy: [{ occurred_at: 'desc' }, { audit_event_id: 'desc' }],
    });
    // 이름은 한 번에 — 이력 줄마다 사용자를 읽지 않는다.
    const actorIds = [...new Set(rows.map((row) => row.performed_by).filter((v): v is bigint => v !== null))];
    // PDA 에서 한 일은 계정이 없고 작업자가 `after_value.workerId` 에 남는다.
    const workerIds = [...new Set(rows.map((row) => storedOf(row).workerId).filter((v): v is string => v !== undefined))].map(BigInt);
    const [users, workers] = await Promise.all([
      this.prisma.app_user.findMany({ where: { app_user_id: { in: actorIds } }, select: { app_user_id: true, user_name: true } }),
      this.prisma.worker.findMany({ where: { worker_id: { in: workerIds } }, select: { worker_id: true, worker_name: true } }),
    ]);
    const nameOf = new Map(users.map((u) => [u.app_user_id, u.user_name]));
    const workerNameOf = new Map(workers.map((w) => [w.worker_id.toString(), w.worker_name]));
    return {
      items: rows.map((row) => {
        const stored = storedOf(row);
        return {
          occurredAt: row.occurred_at.toISOString(),
          actorName: row.performed_by !== null
            ? (nameOf.get(row.performed_by) ?? null)
            : stored.workerId === undefined ? null : (workerNameOf.get(stored.workerId) ?? null),
          eventCode: stored.eventCode ?? row.event_type_code,
          detail: stored.detail ?? {},
        };
      }),
    };
  }

  /** 404 · 지금 방식 요청 409 · 공장 오늘. 트랜잭션 밖이다. */
  private async head(id: number): Promise<{ plantId: bigint; timezone: string; today: string; requestTypeCode: string }> {
    const row = await this.prisma.material_issue_request.findUnique({
      where: { material_issue_request_id: id },
      select: { request_type_code: true, source_warehouse: { select: { plant: { select: { plant_id: true, timezone_code: true } } } } },
    });
    if (row === null) throw new NotFoundException('없는 출고 요청입니다.');
    if (row.source_warehouse === null) throw locked('생산 창고 규칙으로 만든 요청만 고치거나 취소할 수 있습니다.');
    const { plant_id: plantId, timezone_code: timezone } = row.source_warehouse.plant;
    return { plantId, timezone, today: localDate(new Date(), timezone), requestTypeCode: row.request_type_code };
  }

  private async lock(tx: Prisma.TransactionClient, id: number, versionNo: number): Promise<Locked> {
    await lockOpenPickings(tx, [BigInt(id)]);
    await tx.$queryRaw`SELECT 1 FROM logistics.material_issue_request WHERE material_issue_request_id = ${id} FOR UPDATE`;
    const request = await tx.material_issue_request.findUniqueOrThrow({
      where: { material_issue_request_id: id },
      include: {
        material_issue_request_line: { orderBy: { line_no: 'asc' }, include: { item: { select: { item_code: true } } } },
        source_warehouse: { select: { plant: { select: { plant_id: true, timezone_code: true } } } },
      },
    });
    if (request.version_no !== versionNo) assertUpdated(0);
    if (!OPEN.includes(request.status_code) || request.closed_at !== null) {
      throw locked('끝났거나 닫힌 요청은 고칠 수 없습니다.');
    }
    return request;
  }

  /** 진행 있음 — 수량만, 기출고 이상. 남은 피킹을 집은 만큼으로 줄이고 나머지를 새 지시로 낸다(FR-025·026). */
  private async updateStarted(
    tx: Prisma.TransactionClient,
    request: Locked,
    body: MaterialIssueRequestUpdate,
    progress: Awaited<ReturnType<typeof requestProgress>>,
    pickingOrderNo: string,
    appUserId: number,
  ): Promise<void> {
    if (
      (body.issueWorkDate !== undefined && body.issueWorkDate !== dateOf(request.issue_work_date)) ||
      (body.sourceWarehouseId !== undefined && BigInt(body.sourceWarehouseId) !== request.source_warehouse_id) ||
      (body.destinationLocationId !== undefined && BigInt(body.destinationLocationId) !== request.destination_location_id)
    ) {
      throw locked('피킹이 시작된 요청은 출고 작업일·출발 창고·입고지를 바꿀 수 없습니다.');
    }
    if (progress.inFlight) throw locked('집었지만 아직 출고하지 않은 자재가 있습니다. 출고를 마친 뒤 다시 저장하세요.');
    // 통째 요청의 출고 완료는 지시서마다 한 번이다 — 남은 부족은 W/O 마감 때 닫힌다(피처 021 FR-016 · T044).
    if (request.whole_lot && (await tx.picking_order.count({
      where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: request.material_issue_request_id, completion_mode_code: { not: null } },
    })) > 0) {
      throw locked('출고 완료된 LOT 통째 요청은 수량을 고칠 수 없습니다.');
    }
    const wanted = this.wantedQty(request, body);
    const errors: ErrorItem[] = [];
    for (const [index, line] of request.material_issue_request_line.entries()) {
      const qty = wanted.get(line.material_issue_request_line_id);
      if (qty !== undefined && qty.lt(line.issued_qty)) {
        errors.push(field(`lines[${index}].requestedQty`, ERROR_CODE.RANGE, `요청 수량은 기출고량(${line.issued_qty.toString()})보다 적을 수 없습니다.`));
      }
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    if (wanted.size === 0) return;

    // 늘리는 양에도 상한을 건다(FR-012) — 집은 양은 이미 가용에서 빠졌으므로 「요청 − 집은 양」이 쓸 수 있는 양 안이어야 한다.
    const events: Event[] = [];
    await this.cap(tx, request, request.source_warehouse_id as bigint, wanted, progress.picked, events);
    await closePickings(tx, this.documentState, request.material_issue_request_id, appUserId);
    const lines = await tx.material_issue_request_line.findMany({ where: { material_issue_request_id: request.material_issue_request_id } });
    const demands = lines.flatMap((line) => {
      const rest = line.requested_qty.minus(progress.picked.get(line.material_issue_request_line_id) ?? ZERO);
      return rest.gt(0) ? [{ lineNo: line.line_no, itemId: line.item_id, uomId: line.uom_id, qty: rest }] : [];
    });
    if (demands.length > 0 && request.whole_lot) {
      // 통째 요청은 머리만 다시 낸다 — 위에서 열린 지시서를 모두 닫았다(집은 LOT 은 풀었다 · 품목 단위 피킹 1단계 ③).
      await openWholeLotPicking(tx, this.pickingNotices, {
        pickingOrderNo, requestId: request.material_issue_request_id, issueRequestNo: request.issue_request_no,
        warehouseId: request.source_warehouse_id as bigint, workOrderId: request.work_order_id, assignedWorkerId: null,
        itemIds: [...new Set(demands.map((d) => d.itemId))],
      }, appUserId);
    } else if (demands.length > 0) {
      const plantId = request.source_warehouse?.plant.plant_id as bigint;
      const allocation = await allocateStock(tx, { plantId, warehouseId: request.source_warehouse_id as bigint, demands });
      const pickings = await writePicking(
        tx,
        { ...allocation, orderNos: allocation.orders.length === 0 ? [] : [pickingOrderNo], assignedWorkerId: null },
        {
          materialIssueRequestId: request.material_issue_request_id,
          issueRequestNo: request.issue_request_no,
          requestLineIds: new Map(lines.map((line) => [line.line_no, line.material_issue_request_line_id])),
          wholeLot: request.whole_lot,
        },
        appUserId,
      );
      await this.pickingNotices.notify(tx, pickings, {
        workOrderId: request.work_order_id,
        issueRequest: { id: request.material_issue_request_id, no: request.issue_request_no },
        requiredAt: null,
      });
    }
    // 미출고가 모두 0 이면 더 나갈 것이 없다 — 출고 전기와 같은 완료(POSTED)로 옮기고 집은 만큼으로 줄인 피킹도 닫는다(FR-025).
    const done = lines.every((line) => line.requested_qty.lte(line.issued_qty));
    await this.touch(tx, request, done ? { status_code: requestTransition(this.documentState, 'material-issue-request-issue', request.status_code) } : {}, appUserId);
    if (done) await finishPickings(tx, this.documentState, request.material_issue_request_id, appUserId);
    await record(tx, request, events, appUserId);
  }

  /** 진행 없음 — 날짜·창고·입고지·수량. 수량·창고가 바뀌면 상한을 다시 건다(FR-010·012). */
  private async updateWaiting(
    tx: Prisma.TransactionClient,
    request: Locked,
    body: MaterialIssueRequestUpdate,
    head: { plantId: bigint; timezone: string; today: string },
    pickingOrderNo: string,
    appUserId: number,
  ): Promise<void> {
    const workDate = body.issueWorkDate ?? dateOf(request.issue_work_date) ?? head.today;
    if (body.issueWorkDate !== undefined && body.issueWorkDate !== dateOf(request.issue_work_date) && !body.acknowledgeHoliday) {
      const days = await weeklyWorkingDays(tx, head.plantId, head.today);
      const weekday = new Date(`${workDate}T00:00:00Z`).getUTCDay();
      if (weekday === 0 || (days === 5 && weekday === 6)) {
        throw new ContractException(HttpStatus.UNPROCESSABLE_ENTITY, [
          field('issueWorkDate', ERROR_CODE.HOLIDAY_ACK_REQUIRED, `${workDate} 은 공장 휴일입니다. 그래도 바꾸려면 확인 후 다시 저장하세요.`),
        ]);
      }
    }
    const source = body.sourceWarehouseId === undefined ? (request.source_warehouse_id as bigint) : BigInt(body.sourceWarehouseId);
    if (source !== request.source_warehouse_id) await this.assertWarehouse(tx, request, source, head.plantId);
    if (request.destination_location_id === null && body.destinationLocationId !== undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('destinationLocationId', ERROR_CODE.INVALID, '작업지시 직접 출고에는 도착 위치가 없습니다.')]);
    }
    const destination = body.destinationLocationId === undefined ? request.destination_location_id : BigInt(body.destinationLocationId);
    if (destination !== null && destination !== request.destination_location_id && (await tx.location.count({ where: { location_id: destination, is_active: true } })) === 0) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('destinationLocationId', ERROR_CODE.INVALID, '없거나 사용 중지된 위치입니다.')]);
    }

    const events: Event[] = [];
    const wanted = this.wantedQty(request, body);
    if (source !== request.source_warehouse_id) {
      // 출발 창고가 바뀌면 줄 전부를 새 창고의 쓸 수 있는 양으로 다시 담는다 — 소요(요청 + 부족)는 그대로.
      const all = new Map(request.material_issue_request_line.map((line) => [
        line.material_issue_request_line_id,
        wanted.get(line.material_issue_request_line_id) ?? line.requested_qty.plus(line.shortage_qty),
      ]));
      await this.cap(tx, request, source, all, new Map(), events);
    } else if (wanted.size > 0) {
      await this.cap(tx, request, source, wanted, new Map(), events);
    }
    if (request.status_code === 'REGISTERED') await closePickings(tx, this.documentState, request.material_issue_request_id, appUserId);
    if (workDate !== dateOf(request.issue_work_date)) {
      events.unshift({ action: 'ISSUE_DATE_CHANGED', detail: { before: dateOf(request.issue_work_date), after: workDate } });
    }
    if (source !== request.source_warehouse_id) {
      const names = await tx.warehouse.findMany({ where: { warehouse_id: { in: [request.source_warehouse_id as bigint, source] } }, select: { warehouse_id: true, warehouse_name: true } });
      const name = (id: bigint | null) => names.find((w) => w.warehouse_id === id)?.warehouse_name ?? null;
      events.push({ action: 'SOURCE_CHANGED', detail: { before: name(request.source_warehouse_id), after: name(source) } });
    }
    if (destination !== null && destination !== request.destination_location_id) {
      const names = await tx.location.findMany({ where: { location_id: { in: request.destination_location_id === null ? [destination] : [request.destination_location_id, destination] } }, select: { location_id: true, location_name: true } });
      const name = (id: bigint | null) => names.find((l) => l.location_id === id)?.location_name ?? null;
      events.push({ action: 'DESTINATION_CHANGED', detail: { before: name(request.destination_location_id), after: name(destination) } });
    }

    const releaseNow = workDate <= head.today;
    const backToWaiting = request.status_code === 'REGISTERED';
    await this.touch(
      tx,
      request,
      {
        issue_work_date: new Date(`${workDate}T00:00:00.000Z`),
        source_warehouse_id: source,
        destination_location_id: destination,
        ...(backToWaiting ? { status_code: requestTransition(this.documentState, 'material-issue-request-postpone', request.status_code), released_at: null } : {}),
      },
      appUserId,
    );
    await record(tx, request, events, appUserId);
    if (releaseNow) {
      await this.releaser.release(tx, request.material_issue_request_id, pickingOrderNo, appUserId);
    } else if (backToWaiting) {
      await recordRequestAudit(tx, { requestId: request.material_issue_request_id, action: 'REVERTED_TO_WAITING', actorId: appUserId });
    }
  }

  /**
   * 고칠 줄(`targets` — 줄 → 새 소요)만 출발 창고의 쓸 수 있는 양까지 담고 넘는 양은 부족으로 남긴다(FR-012).
   * 쓸 수 있는 양 = 가용 − 다른 요청의 예정 − 이 요청의 고치지 않는 줄이 잡은 예정. 고치지 않는 줄은 값도 이력도 그대로다.
   * 집은 양(`picked`)은 이미 가용에서 빠졌으므로 줄의 예정은 「요청 − 집은 양」이다.
   */
  private async cap(
    tx: Prisma.TransactionClient,
    request: Locked,
    source: bigint,
    targets: Map<bigint, Prisma.Decimal>,
    picked: ReadonlyMap<bigint, Prisma.Decimal>,
    events: Event[],
  ): Promise<void> {
    const lines = request.material_issue_request_line;
    const itemIds = [...new Set(lines.filter((l) => targets.has(l.material_issue_request_line_id)).map((l) => l.item_id))];
    if (itemIds.length === 0) return;
    // W/O 출고 요청은 상한 없이 소요대로 둔다 — 모자란 양은 생산 창고 채우기가 출고 예정으로 세어 채운다(사용자 결정 2026-12-09).
    if (request.work_order_id !== null) {
      for (const line of lines) {
        const need = targets.get(line.material_issue_request_line_id);
        if (need === undefined || (need.eq(line.requested_qty) && line.shortage_qty.eq(0))) continue;
        await tx.material_issue_request_line.update({
          where: { material_issue_request_line_id: line.material_issue_request_line_id },
          data: { requested_qty: need, shortage_qty: ZERO },
        });
        events.push(qtyChanged(line, need, ZERO));
      }
      return;
    }
    await lockPairs(tx, itemIds.map((itemId) => ({ warehouseId: source, itemId })));
    const [available, planned] = await Promise.all([availableQty(tx, [source], itemIds), plannedLines(tx, { warehouseIds: [source], itemIds })]);
    const free = new Map<bigint, Prisma.Decimal>();
    for (const itemId of itemIds) {
      const held = planned
        .filter((l) => l.itemId === itemId && (l.requestId !== request.material_issue_request_id || !targets.has(l.requestLineId)))
        .reduce((sum, l) => sum.plus(l.plannedQty), ZERO);
      free.set(itemId, Prisma.Decimal.max((available.get(pairKey(source, itemId)) ?? ZERO).minus(held), ZERO));
    }
    for (const line of lines) {
      const need = targets.get(line.material_issue_request_line_id);
      if (need === undefined) continue;
      const took = picked.get(line.material_issue_request_line_id) ?? ZERO;
      const left = free.get(line.item_id) ?? ZERO;
      const requested = Prisma.Decimal.min(need, took.plus(left));
      free.set(line.item_id, Prisma.Decimal.max(left.minus(requested.minus(took)), ZERO));
      const shortage = need.minus(requested);
      if (requested.eq(line.requested_qty) && shortage.eq(line.shortage_qty)) continue;
      await tx.material_issue_request_line.update({
        where: { material_issue_request_line_id: line.material_issue_request_line_id },
        data: { requested_qty: requested, shortage_qty: shortage },
      });
      events.push(qtyChanged(line, requested, shortage));
    }
  }

  private wantedQty(request: Locked, body: MaterialIssueRequestUpdate): Map<bigint, Prisma.Decimal> {
    const own = new Set(request.material_issue_request_line.map((line) => String(line.material_issue_request_line_id)));
    const errors = (body.lines ?? [])
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => !own.has(String(line.materialIssueRequestLineId)))
      .map(({ index }) => field(`lines[${index}].materialIssueRequestLineId`, ERROR_CODE.INVALID, '이 요청의 줄이 아닙니다.'));
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    return new Map((body.lines ?? []).map((line) => [BigInt(line.materialIssueRequestLineId), new Prisma.Decimal(line.requestedQty)]));
  }

  /** 새 출발 창고는 이 공장의 활성 생산창고여야 한다(FR-010 「출발 생산 창고」). */
  private async assertWarehouse(tx: Prisma.TransactionClient, request: Locked, warehouseId: bigint, plantId: bigint): Promise<void> {
    // 수정은 W/O 요청만 온다(창고 보충 요청은 update 입구에서 409).
    const workOrder = await tx.work_order.findUniqueOrThrow({ where: { work_order_id: request.work_order_id as bigint }, select: { production_line_id: true } });
    const scope = workOrder.production_line_id === null ? null : await resolveCandidates(tx, plantId);
    if (scope === null || !scope.warehouseIds.includes(warehouseId)) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('sourceWarehouseId', ERROR_CODE.INVALID, '이 공장의 사용 중인 생산창고가 아닙니다.')]);
    }
  }

  private async touch(tx: Prisma.TransactionClient, request: Locked, data: Prisma.material_issue_requestUncheckedUpdateInput, appUserId: number): Promise<void> {
    await tx.material_issue_request.update({
      where: { material_issue_request_id: request.material_issue_request_id },
      data: { ...data, updated_at: new Date(), updated_by: appUserId, version_no: { increment: 1 } },
    });
  }
}

/** 경로 권한은 W-02-11·W-02-12 어느 하나다 — 요청 유형이 어느 화면 몫인지 가른다(피처 004 contracts §1, 취소·이력). */
function storedOf(row: { after_value: Prisma.JsonValue | null }): { eventCode?: string; detail?: RequestEventDetail; workerId?: string } {
  return (row.after_value ?? {}) as { eventCode?: string; detail?: RequestEventDetail; workerId?: string };
}

function assertScreenOf(requestTypeCode: string, permissions: readonly string[]): void {
  if (!permissions.includes(requestTypeCode === REPLENISHMENT ? 'W-02-12' : 'W-02-11')) {
    throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '이 기능을 쓸 권한이 없습니다.' }]);
  }
}

const locked = (message: string): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

function dateOf(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

/** 소요(요청 + 부족)가 바뀌었다 — 요청이 상한에 걸려 그대로여도 부족이 바뀌면 남긴다(FR-027). */
function qtyChanged(line: Locked['material_issue_request_line'][number], qty: Prisma.Decimal, shortage: Prisma.Decimal): Event {
  return {
    action: 'QTY_CHANGED',
    detail: {
      itemCode: line.item.item_code,
      before: line.requested_qty.toNumber(),
      after: qty.toNumber(),
      shortageBefore: line.shortage_qty.toNumber(),
      shortageAfter: shortage.toNumber(),
    },
  };
}

/** 한 저장의 바뀐 칸마다 이력 한 줄 — 같은 시각이다. */
async function record(tx: Prisma.TransactionClient, request: Locked, events: Event[], appUserId: number): Promise<void> {
  const at = new Date();
  for (const event of events) {
    await recordRequestAudit(tx, { requestId: request.material_issue_request_id, action: event.action, actorId: appUserId, detail: event.detail, at });
  }
}

