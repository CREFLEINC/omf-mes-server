import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../../audit/terminal-worker-audit';
import { ConflictException, ContractException, ERROR_CODE, field } from '../../../common/errors';
import { DocumentStateService } from '../../../core/document-state';
import { InventoryPostingService } from '../../../core/inventory-posting';
import { NumberingService } from '../../../core/numbering';
import { PrismaService } from '../../../prisma/prisma.service';
import { RepickService } from '../../material-issue-request/repick.service';
import { resolveIssueDestination } from '../../goods-issue/issue-destination';
import { followUpIssue } from '../../goods-issue/issue-followup';
import { GoodsIssueLineWriteInput, postIssue } from '../../goods-issue/issue-posting';
import { LogisticsWriteActor } from '../../logistics-write-actor';
import { PickingOrderDetail } from '../picking-view';
import { completionOf } from './completion-record';
import { CompletionPreview, completionPreview, tokenOf } from './completion-preview';
import { lockLots } from './lot-balances';
import { LockedOrder, PickLotService, assertOpen, conflict, lockWholeLotOrder } from './pick-lot.service';

/** 계약 `PickingCompletion`. businessDate 는 단말이 보낸다(C-8) — 원장 업무일. */
export interface PickingCompletionBody {
  token: string;
  confirmUnpicked?: boolean;
  businessDate: string;
  occurredAt?: string;
}

export interface PickingCompletionResult {
  pickingOrder: PickingOrderDetail;
  goodsIssueId: number;
  goodsIssueNo: string;
}

/** 출고 유형 — 지금 PDA 출고 기본값(생산 투입). 화면이 고르지 않는다(plan 설계 세부). */
const ISSUE_TYPE_PRODUCTION = 'PRODUCTION';
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };
/** 멱등 기록 트랜잭션 — 출고 완료 트랜잭션을 감싸므로 그보다 길어야 한다. 짧으면 출고 완료은 커밋됐는데 응답이 500 이 된다(12-14 실측). */
export const COMPLETION_IDEMPOTENCY_OPTIONS = { timeout: TRANSACTION_OPTIONS.timeout + 5_000, maxWait: 5_000 };

/**
 * 통째 지시서 출고 완료(피처 021 R-6 · FR-011~FR-017). 지시서 헤더 `FOR UPDATE` → 이미 완료 → 열림 → 미리보기를 같은 함수로
 * 다시 계산해 token 대조 → 막힘 → 피킹 없는 출고 확인 → (UNPICKED 면 목록대로 통째 집기) → 집지 않은 추천 줄 삭제 →
 * 집은 줄마다 출고 줄(pickingLineId)로 즉시 전기(분할 없음) → 원천 정리(요청 기출고·지시서 닫힘) → 완료 기록.
 * 한 지시서에 한 번 — 두 번째(동시 포함)는 헤더 잠금 뒤 상태로 409 ALREADY_COMPLETED.
 */
@Injectable()
export class PickingCompletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly documentState: DocumentStateService,
    private readonly numbering: NumberingService,
    private readonly picks: PickLotService,
    private readonly repicks: RepickService,
  ) {}

  async preview(pickingOrderId: number): Promise<CompletionPreview> {
    return this.prisma.$transaction(async (tx) => {
      const order = await lockWholeLotOrder(tx, pickingOrderId, false);
      await assertNotCompleted(tx, order);
      await assertOpen(tx, order);
      return completionPreview(tx, order);
    });
  }

  async complete(pickingOrderId: number, body: PickingCompletionBody, actor: LogisticsWriteActor): Promise<PickingCompletionResult> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.businessDate ?? '') || Number.isNaN(Date.parse(`${body.businessDate}T00:00:00Z`))) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('businessDate', ERROR_CODE.INVALID, '영업일(YYYY-MM-DD)이 필요합니다.')]);
    }
    const occurredAt = body.occurredAt === undefined ? new Date() : new Date(body.occurredAt);
    const head = await this.prisma.picking_order.findUnique({ where: { picking_order_id: pickingOrderId }, select: { warehouse: { select: { plant_id: true } } } });
    // ⛔ 채번은 트랜잭션 «밖»이다(P2024). 못 쓴 번호는 결번이다.
    const goodsIssueNo = head === null ? '' : await this.numbering.next('GOODS_ISSUE', head.warehouse.plant_id, body.businessDate);
    const goodsIssueId = await this.prisma.$transaction(async (tx) => {
      const order = await lockWholeLotOrder(tx, pickingOrderId);
      await assertNotCompleted(tx, order);
      await assertOpen(tx, order);
      // 집은 LOT 을 미리보기 전에 잠근다 — 확인 뒤 걸린 보류가 아래 막힘(LOT_HELD)에 보이고, 출고 전기 사이에 끼어들지 못한다.
      const picked = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id, picked_qty: { gt: 0 } }, select: { lot_id: true } });
      await lockLots(tx, picked.map((line) => line.lot_id));
      const preview = await completionPreview(tx, order);
      if (preview.token !== body.token) {
        throw conflict('COMPLETION_CHANGED', '출고 목록이 바뀌었습니다. 바뀐 목록을 확인하세요.', undefined, { preview });
      }
      const blocker = preview.blockers[0];
      if (blocker !== undefined) {
        throw conflict(blocker.code, blocker.code === 'LOT_HELD'
          ? '보류된 LOT 이 있습니다 — 집기 취소 뒤 다른 LOT 을 집으세요.'
          : '피킹을 시작한 지시서는 모든 자재를 피킹해야 출고할 수 있습니다.', undefined, { blockers: preview.blockers });
      }
      if (preview.mode === 'UNPICKED' && body.confirmUnpicked !== true) {
        throw new ContractException(HttpStatus.UNPROCESSABLE_ENTITY, [{
          scope: 'screen', code: 'UNPICKED_CONFIRM_REQUIRED', message: '피킹 작업 기록이 없습니다. 실제 출고되는 자재를 확인한 뒤 확인 완료를 누르세요.',
        }]);
      }
      if (preview.lots.length === 0) throw conflict('STATE_LOCKED', '출고할 LOT 이 없습니다 — 이 창고에 쓸 수 있는 재고가 없습니다.');
      if (preview.mode === 'UNPICKED') await this.pickPreview(tx, order, preview, actor);
      const issueId = await this.post(tx, order, { goodsIssueNo, businessDate: body.businessDate, occurredAt }, actor);
      await tx.picking_order.update({
        where: { picking_order_id: order.picking_order_id },
        data: {
          completion_mode_code: preview.mode, completed_at: new Date(), completed_by: actor.appUserId == null ? null : BigInt(actor.appUserId),
          completed_terminal_id: actor.terminalAudit?.terminalId ?? null, completed_worker_id: actor.workerId ?? null,
          version_no: { increment: 1 }, updated_at: new Date(),
        },
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'PICKING_ORDER', targetId: order.picking_order_id, eventTypeCode: 'COMPLETE' });
      }
      return issueId;
    }, TRANSACTION_OPTIONS);
    // 덜 나간 양이 남았고 그사이 재고가 들어왔으면 지시를 한 장 더 낸다(W/O 배포 자재 부족 개편 ⑤).
    const source = await this.prisma.picking_order.findUnique({ where: { picking_order_id: pickingOrderId }, select: { source_document_id: true } });
    if (source !== null) await this.repicks.afterCompletion({ requestId: source.source_document_id, businessDate: body.businessDate, appUserId: actor.appUserId ?? null });
    return { pickingOrder: await this.picks.detail(this.prisma, { picking_order_id: BigInt(pickingOrderId) }), goodsIssueId: Number(goodsIssueId), goodsIssueNo };
  }

  /**
   * 피킹 없는 출고 — 확인한 목록의 LOT 을 차례로 통째 집는다(집기와 같은 검사·잡아 두기).
   * 미리보기는 잠그지 않고 읽는다. 잔액 잠금을 기다리는 사이 다른 지시서가 같은 LOT 을 먼저 내 가거나 집거나 보류가 걸리면
   * 집기가 NOT_IN_WAREHOUSE·LOT_NOT_PICKABLE·LOT_PICKED_ELSEWHERE 등으로 막힌다. 그때 목록이 실제로 바뀌었으면 위 token 불일치와
   * 같은 409 COMPLETION_CHANGED + 새 목록으로 낸다. 앞서 집은 LOT 을 SAVEPOINT 로 되돌려야 새 목록이 피킹 0건(UNPICKED)으로 나온다.
   * 목록이 그대로면 경합이 아니므로 원래 거절을 낸다.
   * 집기는 잔액을 잠근 순간의 가용을 집으므로, 그사이 수량·위치가 바뀌면 거절 없이 바뀐 양을 집는다. 그래서 집은 줄로 token 을
   * 다시 만들어 확인한 목록과 대조한다 — 다르면 거절이 없었어도 COMPLETION_CHANGED 다.
   */
  private async pickPreview(tx: Prisma.TransactionClient, order: LockedOrder, preview: CompletionPreview, actor: LogisticsWriteActor): Promise<void> {
    const lotIds = [...new Set(preview.lots.map((lot) => BigInt(lot.lotId)))];
    // 목록의 LOT 전부를 집기 전에 한 번에 잠근다 — 그사이 걸린 보류는 집기가 LOT_NOT_PICKABLE 로 막아 아래에서 목록 바뀜이 된다.
    const lots = await lockLots(tx, lotIds);
    await tx.$executeRawUnsafe('SAVEPOINT unpicked_complete');
    let rejection: ConflictException | ContractException | null = null;
    try {
      for (const lotId of lotIds) {
        const lines = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id } });
        await this.picks.pickWhole(tx, order, lots.find((lot) => lot.lot_id === lotId) as (typeof lots)[number], lines, actor);
      }
    } catch (error) {
      if (!(error instanceof ConflictException || error instanceof ContractException)) throw error;
      rejection = error;
    }
    if (rejection === null && (await pickedToken(tx, order, preview.mode)) === preview.token) {
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT unpicked_complete');
      return;
    }
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT unpicked_complete');
    const changed = await completionPreview(tx, order);
    if (rejection !== null && changed.token === preview.token) throw rejection;
    throw conflict('COMPLETION_CHANGED', '출고 목록이 바뀌었습니다. 바뀐 목록을 확인하세요.', undefined, { preview: changed });
  }

  /** 집지 않은 줄을 지우고 집은 줄마다 출고 줄로 즉시 전기한다(집은 잔액 행이 둘이면 행마다 한 줄) — 분할 끔(R-7), 원천 PICKING_ORDER(F-15). */
  private async post(
    tx: Prisma.TransactionClient,
    order: LockedOrder,
    input: { goodsIssueNo: string; businessDate: string; occurredAt: Date },
    actor: LogisticsWriteActor,
  ): Promise<bigint> {
    await tx.picking_line.deleteMany({ where: { picking_order_id: order.picking_order_id, picked_qty: 0 } });
    const lines = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id }, orderBy: { line_no: 'asc' } });
    const destination = await resolveIssueDestination(tx, {
      sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: order.picking_order_id, lines: lines.map((l) => ({ sourceLocationId: l.location_id })),
    });
    const createdBy = actor.appUserId == null ? null : BigInt(actor.appUserId);
    const issue = await tx.goods_issue.create({
      data: {
        goods_issue_no: input.goodsIssueNo, issue_type_code: ISSUE_TYPE_PRODUCTION, source_document_type_code: 'PICKING_ORDER',
        source_document_id: order.picking_order_id, source_warehouse_id: order.warehouse_id, destination_type_code: destination.typeCode,
        destination_id: destination.id, issued_at: input.occurredAt, status_code: 'REGISTERED', created_by: createdBy,
      },
    });
    const written: GoodsIssueLineWriteInput[] = [];
    for (const [index, line] of lines.entries()) {
      const created = await tx.goods_issue_line.create({
        data: {
          goods_issue_id: issue.goods_issue_id, line_no: index + 1, picking_line_id: line.picking_line_id, item_id: line.item_id, lot_id: line.lot_id,
          issue_qty: line.picked_qty, uom_id: line.uom_id, source_location_id: line.location_id, created_by: createdBy,
        },
      });
      written.push({
        goodsIssueLineId: created.goods_issue_line_id, pickingLineId: line.picking_line_id, itemId: line.item_id, lotId: line.lot_id,
        issueQty: line.picked_qty, uomId: line.uom_id, sourceLocationId: line.location_id,
      });
    }
    await postIssue(tx, this.posting, {
      header: {
        goodsIssueId: issue.goods_issue_id, goodsIssueNo: issue.goods_issue_no, issueTypeCode: ISSUE_TYPE_PRODUCTION, sourceDocumentTypeCode: 'PICKING_ORDER',
        sourceDocumentId: order.picking_order_id, sourceWarehouseId: order.warehouse_id, destinationTypeCode: destination.typeCode, destinationId: destination.id,
      },
      lines: written, businessDate: input.businessDate, occurredAt: input.occurredAt, splitPartial: false,
      // 집기가 한 위치의 정상·검사 대기 행을 함께 집었으면 행마다 원래 품질로 따로 낸다.
      splitPickedRows: true,
    }, actor.appUserId);
    await tx.goods_issue.update({ where: { goods_issue_id: issue.goods_issue_id }, data: { status_code: 'POSTED' } });
    // 요청 기출고 가산·요청 닫힘(부족이 남으면 열린 채)·피킹 지시 닫힘(집은 줄 전부가 나갔다) — 지금 출고와 같은 정리.
    await followUpIssue(tx, this.documentState, { sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: order.picking_order_id, lines: written, appUserId: actor.appUserId });
    if (actor.terminalAudit !== undefined) {
      await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'GOODS_ISSUE', targetId: issue.goods_issue_id, eventTypeCode: 'CREATE' });
    }
    return issue.goods_issue_id;
  }
}

/** 집은 줄로 만든 token — 미리보기 token 과 같은 식이다. version 은 잠근 헤더 값(집기가 올린 값이 아니다). */
async function pickedToken(tx: Prisma.TransactionClient, order: LockedOrder, mode: CompletionPreview['mode']): Promise<string> {
  const picked = await tx.picking_line.findMany({ where: { picking_order_id: order.picking_order_id, picked_qty: { gt: 0 } } });
  return tokenOf(mode, picked.map((l) => ({ lotId: l.lot_id, locationId: l.location_id, itemId: l.item_id, qty: l.picked_qty, recommended: l.recommended })), order.version_no);
}

/** 이미 출고 완료(FR-016) — 409 ALREADY_COMPLETED + 완료한 사람·시각. */
async function assertNotCompleted(tx: Prisma.TransactionClient, order: LockedOrder): Promise<void> {
  const row = await tx.picking_order.findUniqueOrThrow({ where: { picking_order_id: order.picking_order_id } });
  const completion = await completionOf(tx, row);
  if (completion === null) return;
  throw conflict('ALREADY_COMPLETED', '이미 출고 완료된 지시서입니다.', {
    completedByName: completion.completedByName ?? '', completedAt: completion.completedAt,
  });
}
