import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../../auth/session-resolver.service';
import { TerminalAccess } from '../../../auth/terminal-access';
import { Contract } from '../../../common/contract';
import { FAMILY_CONFLICT_CODE } from '../../../common/idempotency';
import { PrismaService } from '../../../prisma/prisma.service';
import { loadFinalCloseFacts } from '../final-close-load';
import { InboundGroupRow, inboundGroups } from '../../material-consumption/inbound-fifo';
import { assertTerminalMaterialReturnScope, materialReturnActorOf } from '../../terminal-access/terminal-material-return-scope';
import { assertTerminalWorkOrderReadScope } from '../../terminal-access/terminal-work-order-read-scope';
import { IssuedLotRow, issuedLotRow } from '../issued-lots';
import { WorkOrderItemRequirement, itemRequirements } from '../item-requirements';
import { PendingIssueView, pendingIssuesOf } from '../pending-issues';
import { productionReturnByLot } from './close-adjustment-lot-return';
import { CloseAdjustmentView } from './close-adjustment-view';
import { CloseAdjustmentBatch } from './close-adjustment-batch';
import { CloseAdjustmentActor } from './close-adjustment-actor';
import { CloseAdjustmentCreate, CloseAdjustmentService } from './close-adjustment.service';
import { leftoverByLot, surplusOf, transferPlanByLot } from './leftover';
import { blockedLotReasons } from './close-adjustment-rules';
import { TransferPlanSettleService, TransferPlanSettledRow } from './transfer-plan-settle.service';
import { TransferTargetsView, transferTargets } from './transfer-targets';

const CREATE = 'POST /production/work-orders/{workOrderId}/close-adjustments';
const BATCH = 'POST /production/work-orders/{workOrderId}/close-adjustments:batch';
const CANCEL = 'POST /production/work-orders/{workOrderId}/close-adjustments/{adjustmentId}:cancel';
const SETTLE = 'POST /production/work-orders/{workOrderId}/transfer-plans:settle';

/**
 * 최종 마감 소모 조정(피처 020 · omf-all-around#370 · contracts §3·§4) — 관리웹 W-02-05 최종 마감 구역과 POP 반납 처리(P-02-16).
 * POP 은 단말 공정 매핑 「반납 가능」이 켜진 단말만 현장 반납을 등록·취소한다(`terminal-material-return-scope.ts`).
 * W/O 출고 LOT 조회는 POP 투입(P-02-03 · 「자재 투입」)·반납 처리 단말도 읽는다.
 */
@Controller('production/work-orders')
export class CloseAdjustmentController {
  constructor(
    private readonly prisma: PrismaService, private readonly adjustments: CloseAdjustmentService, private readonly settles: TransferPlanSettleService,
  ) {}

  @Get(':workOrderId/issued-lots')
  @Contract('GET /production/work-orders/{workOrderId}/issued-lots')
  // 반납 처리(피처 020 · P-02-16) — 현장 반납 등록·취소는 「반납 가능」 POP 만. 출고 LOT 조회는 투입(P-02-03)도 읽는다.
  // MOBILE — PDA 자재 투입(사용자 결정 2026-12-26)이 「투입할 자재」를 읽는다. 생산 창고 PDA ∧ 단말 공장의 배포된 W/O.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalMaterialReturnScope)
  async issuedLots(
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
  ): Promise<{ items: IssuedLotRow[]; pendingIssues: PendingIssueView[]; requirements: WorkOrderItemRequirement[]; inboundGroups: InboundGroupRow[] }> {
    // 남는 양(leftoverQty)은 최종 마감 대조의 품목 남는 양을 나눈 것이라 대조 셈을 함께 읽는다 — transfer-targets 의 surplusQty 와 같은 값이다.
    const facts = await loadFinalCloseFacts(this.prisma, BigInt(workOrderId));
    const { issuedLots, reconcile } = facts;
    const leftover = leftoverByLot(issuedLots.lots, (itemId) => surplusOf(reconcile, itemId));
    const blocked = await blockedLotReasons(this.prisma, issuedLots.lots.map((lot) => lot.lotId));
    // 이관 예정은 이관할 수 있는 LOT 에만 나눈다 — 화면이 막힌 LOT 의 기본 처리를 「이관」으로 띄우지 않게.
    const plans = await transferPlanByLot(this.prisma, BigInt(workOrderId), issuedLots.lots.filter((lot) => !blocked.has(lot.lotId)));
    const returns = await productionReturnByLot(this.prisma, BigInt(workOrderId), issuedLots.lots);
    const pendingIssues = await pendingIssuesOf(this.prisma, BigInt(workOrderId));
    const requirements = await itemRequirements(this.prisma, facts);
    const materials = [...requirements.map((row) => BigInt(row.itemId)), ...issuedLots.lots.filter((lot) => lot.lotTypeCode === 'MATERIAL').map((lot) => lot.itemId)];
    return {
      pendingIssues,
      requirements,
      inboundGroups: await inboundGroups(this.prisma, issuedLots, materials),
      items: issuedLots.lots.map((lot) => {
        const plan = plans.get(lot.lotId);
        const reason = blocked.get(lot.lotId);
        return {
          ...issuedLotRow(lot, issuedLots, leftover.get(lot.lotId)), ...(plan === undefined ? {} : { transferPlan: plan }), ...returns.get(lot.lotId),
          ...(reason === undefined ? {} : { transferBlockedReason: reason }),
        };
      }),
    };
  }

  @Get(':workOrderId/transfer-targets')
  @Contract('GET /production/work-orders/{workOrderId}/transfer-targets')
  @TerminalAccess(['POP'], assertTerminalMaterialReturnScope)
  transferTargets(@Param('workOrderId', ParseIntPipe) workOrderId: number, @Query('lotId', ParseIntPipe) lotId: number): Promise<TransferTargetsView> {
    return transferTargets(this.prisma, BigInt(workOrderId), BigInt(lotId));
  }

  @Get(':workOrderId/close-adjustments')
  @Contract('GET /production/work-orders/{workOrderId}/close-adjustments')
  // 「작업 이력」의 탭(사용자 결정 2026-12-09) — 그 W/O 의 반납(마감 조정)·툴 사용실적. `workHistory=true` 로만 읽는다.
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  list(@Param('workOrderId', ParseIntPipe) workOrderId: number, @Query('kind') kind?: string): Promise<{ items: CloseAdjustmentView[] }> {
    return this.adjustments.list(workOrderId, kind);
  }

  @Post(':workOrderId/close-adjustments')
  @Contract(CREATE)
  @TerminalAccess(['POP'], assertTerminalMaterialReturnScope)
  create(@Req() request: Request, @Param('workOrderId', ParseIntPipe) workOrderId: number, @Body() body: CloseAdjustmentCreate): Promise<CloseAdjustmentView> {
    return this.adjustments.create(request, workOrderId, body, actorOf(request, CREATE), FAMILY_CONFLICT_CODE);
  }

  /** 조정안 한 번에 등록(개편 ④b) — 관리웹 W-02-05-FINAL 만(POP 단말 범위에 없다). */
  @Post(':workOrderId/close-adjustments\\:batch')
  @Contract(BATCH)
  createBatch(
    @Req() request: Request, @Param('workOrderId', ParseIntPipe) workOrderId: number, @Body() body: CloseAdjustmentBatch,
  ): Promise<{ items: CloseAdjustmentView[] }> {
    return this.adjustments.createBatch(request, workOrderId, body, actorOf(request, BATCH), FAMILY_CONFLICT_CODE);
  }

  @Post(':workOrderId/close-adjustments/:adjustmentId\\:cancel')
  @HttpCode(HttpStatus.OK)
  @Contract(CANCEL)
  @TerminalAccess(['POP'], assertTerminalMaterialReturnScope)
  cancel(
    @Req() request: Request, @Param('workOrderId', ParseIntPipe) workOrderId: number, @Param('adjustmentId', ParseIntPipe) adjustmentId: number,
  ): Promise<CloseAdjustmentView> {
    return this.adjustments.cancel(request, workOrderId, adjustmentId, actorOf(request, CANCEL), FAMILY_CONFLICT_CODE);
  }

  @Post(':workOrderId/transfer-plans\\:settle')
  @HttpCode(HttpStatus.OK)
  @Contract(SETTLE)
  // 「남은 자재」 단계 [마침] — 이관 예정 확정(C안).
  @TerminalAccess(['POP'], assertTerminalMaterialReturnScope)
  settle(@Req() request: Request, @Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<{ items: TransferPlanSettledRow[] }> {
    return this.settles.settleStepDone(request, workOrderId, actorOf(request, SETTLE), FAMILY_CONFLICT_CODE);
  }
}

function actorOf(request: Request, key: string): CloseAdjustmentActor {
  const actor = materialReturnActorOf(request, key);
  return actor.appUserId === undefined ? actor : { ...actor, permissions: currentSession(request)?.permissions ?? [] };
}
