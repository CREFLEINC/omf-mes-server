import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { ifMatchVersion } from '../../common/optimistic-lock';
import type { components } from '../../contracts/logistics';
import { assertTerminalLogisticsScope, currentTerminalLogisticsWorkerId } from '../terminal-access/terminal-logistics-scope';
import { terminalListScope } from '../terminal-list-scope';
import { PickingLinePick, PickingPickService } from './picking-pick.service';
import { PickItemService, PickedItem, PickingItemPick } from './pick-item.service';
import { PickingOrderQuery, PickingQueryService } from './picking-query.service';
import { PickingLineLotUnpick, PickingUnpickLotsService } from './picking-unpick-lots.service';
import { PickingIssueScanService, waitingScans } from './picking-issue-scan.service';
import { PickingLineView, PickingOrderDetail } from './picking-view';
import { PickingZoneService } from './picking-zone.service';
import { CompletionPreview } from './whole-lot/completion-preview';
import { PickingCompletionBody, PickingCompletionResult, PickingCompletionService } from './whole-lot/completion.service';
import { PickLotService, PickingLotPick, PickingLotUnpick } from './whole-lot/pick-lot.service';

/**
 * 피킹 지시 조회 2건. 화면 `M-01-08`(자재 출고 피킹).
 * ⛔ ETag 를 안 내린다 — 계약이 이 둘에 응답 헤더를 선언하지 않는다(I-8.md §1-1 · §9-2).
 * 403 도 미선언이라 권한 표를 손대지 않는다 — 목록의 `M-01-08` 은 도출표가 이미 갖고 있고
 * 가드는 계약이 403 을 선언한 자리에서만 본다(`permission.guard.ts`).
 */
@Controller('logistics/picking-orders')
export class PickingController {
  constructor(
    private readonly queries: PickingQueryService,
    private readonly picks: PickingPickService,
    private readonly unpicks: PickingUnpickLotsService,
    private readonly items: PickItemService,
    private readonly lots: PickLotService,
    private readonly completions: PickingCompletionService,
    private readonly zones: PickingZoneService,
    private readonly scans: PickingIssueScanService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /logistics/picking-orders')
  // POP 은 창고가 지정된 단말만 — 창고 POP 홈이 그 창고의 열린 출고 요청을 보인다(omf-mes-client#2758 · 사용자 결정 2026-12-25).
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  list(@Req() request: Request, @Query() query: PickingOrderQuery): ReturnType<PickingQueryService['list']> {
    return this.queries.list(query, terminalListScope(request));
  }

  @Get(':pickingOrderId')
  @Contract('GET /logistics/picking-orders/{pickingOrderId}')
  // POP 은 창고 POP 「출고 요청」 탭(P-06-05)이 요청 하나를 펼쳐 본다 — 읽기만, 목록과 같은 범위(사용자 결정 2026-12-25).
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  async get(
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
  ): Promise<PickingOrderDetail & { zoneSelections: components['schemas']['PickingZoneSelection'][]; issueScans: components['schemas']['PickingIssueScan'][] }> {
    const [detail, zoneSelections, saved] = await Promise.all([
      // 통째 지시서의 「다 집음」은 이 창고에 더 집을 LOT 이 있는지까지 본다 — 집기 응답과 같은 되읽기.
      this.lots.detail(this.queries.db, { picking_order_id: BigInt(pickingOrderId) }),
      this.zones.list(pickingOrderId),
      this.scans.list(pickingOrderId),
    ]);
    return { ...detail, zoneSelections, issueScans: waitingScans(saved, detail.lines) };
  }

  /** 이 PDA 가 고른 구역(사용자 승인 2026-12-31) — 덮어쓰기라 멱등 기록을 남기지 않는다. 기기마다 하나라 단말만 부른다. */
  @Put(':pickingOrderId/my-zones')
  @Contract('PUT /logistics/picking-orders/{pickingOrderId}/my-zones')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.NO_CONTENT)
  saveMyZones(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: components['schemas']['PickingZoneSelectionWrite'],
  ): Promise<void> {
    const terminal = currentTerminal(request);
    const workerId = currentTerminalLogisticsWorkerId(request);
    if (terminal === undefined || workerId === undefined) throw new UnauthorizedException('단말 인증 범위 밖입니다.');
    return this.zones.save(pickingOrderId, terminal.terminalId, workerId, body.zones);
  }

  /** 이 PDA 가 스캔했고 아직 출고하지 않은 것(사용자 승인 2027-01-01) — 구역처럼 덮어쓰기라 멱등 기록을 남기지 않는다. */
  @Put(':pickingOrderId/my-issue-scans')
  @Contract('PUT /logistics/picking-orders/{pickingOrderId}/my-issue-scans')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.NO_CONTENT)
  saveMyIssueScans(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: components['schemas']['PickingIssueScanWrite'],
  ): Promise<void> {
    const terminal = currentTerminal(request);
    const workerId = currentTerminalLogisticsWorkerId(request);
    if (terminal === undefined || workerId === undefined) throw new UnauthorizedException('단말 인증 범위 밖입니다.');
    return this.scans.save(pickingOrderId, terminal.terminalId, workerId, body);
  }

  /**
   * 라인 피킹. ⛔ `runVersioned` 를 못 쓴다 — If-Match 가 **선택**이라 토큰이 없으면 저쪽이
   * 던져 500 이 된다(`master-write.ts:48-51` · `:complete` 와 같은 가름).
   * ⛔ `setEtag` 를 부르지 않는다 — 계약이 이 200 에 응답 헤더를 선언하지 않았다(§9-2).
   */
  @Post(':pickingOrderId/lines/:pickingLineId\\:pick')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  // 계약 응답이 200 이다 — Nest 의 `@Post` 기본값 201 을 되돌린다.
  @HttpCode(HttpStatus.OK)
  pick(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Param('pickingLineId', ParseIntPipe) pickingLineId: number,
    @Body() body: PickingLinePick,
  ): Promise<PickingLineView> {
    // ⛔ 헤더는 계약 검증 가드가 안 본다(`contract-validator.ts:206-207`) — 필수 판정은 서비스 몫이다.
    const workerNo = request.headers['x-worker-no'];
    const context = {
      workerNo: typeof workerNo === 'string' ? workerNo : undefined,
      version: ifMatchVersion(request),
      actor: logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick'),
    };

    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) =>
      this.picks.pick(pickingOrderId, pickingLineId, body, context, transact),
    );
  }

  /** 소포장 빼기(사용자 결정 2026-12-21 · R2) — 잘못 집은 것을 출고 전에 바로잡는다. If-Match 는 `:pick` 처럼 선택이다. */
  @Post(':pickingOrderId/lines/:pickingLineId\\:unpick-lots')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:unpick-lots')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  unpickLots(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Param('pickingLineId', ParseIntPipe) pickingLineId: number,
    @Body() body: PickingLineLotUnpick,
  ): Promise<PickingLineView> {
    const workerNo = request.headers['x-worker-no'];
    const context = {
      workerNo: typeof workerNo === 'string' ? workerNo : undefined,
      version: ifMatchVersion(request),
      actor: logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:unpick-lots'),
    };
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) =>
      this.unpicks.unpickLots(pickingOrderId, pickingLineId, body, context, transact),
    );
  }

  /** 품목 단위 지시서의 LOT 집기(사용자 결정 2026-12-26) — 줄을 고르지 않는다. 나중에 들어온 LOT 도 집는다. */
  @Post(':pickingOrderId\\:pick-item')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}:pick-item')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  pickItem(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: PickingItemPick,
  ): Promise<PickedItem> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}:pick-item');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.items.pickItem(pickingOrderId, body, actor, transact));
  }

  /** 통째 지시서 LOT 통째 집기(피처 021 · PDA M-01-16). 온라인 전용 — 화면이 오프라인 대기열에 넣지 않는다(FR-018). */
  @Post(':pickingOrderId\\:pick-lot')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}:pick-lot')
  // 생산창고 출고(피처 021 · M-01-16) — 통째 지시서 LOT 집기·집기 취소. 지시서는 단말 공장의 것만.
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  pickLot(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: PickingLotPick,
  ): Promise<PickingOrderDetail & { alreadyPicked: boolean }> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}:pick-lot');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.lots.pickLot(pickingOrderId, body, actor, transact));
  }

  /** 집기 취소(피처 021 R-5) — 추천 줄은 집은 양만 0, 추천 밖 줄은 지운다. */
  @Post(':pickingOrderId\\:unpick-lot')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}:unpick-lot')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  unpickLot(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: PickingLotUnpick,
  ): Promise<PickingOrderDetail> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}:unpick-lot');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.lots.unpickLot(pickingOrderId, body, actor, transact));
  }

  /** 출고 완료 미리보기(피처 021 R-6) — 나갈 LOT·품목 요청/출고/초과/부족·막힘·token. */
  @Get(':pickingOrderId/completion-preview')
  @Contract('GET /logistics/picking-orders/{pickingOrderId}/completion-preview')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  preview(@Param('pickingOrderId', ParseIntPipe) pickingOrderId: number): Promise<CompletionPreview> {
    return this.completions.preview(pickingOrderId);
  }

  /** 출고 완료(피처 021 FR-011~FR-017) — 지시서 한 번. 온라인 전용(FR-018). */
  @Post(':pickingOrderId\\:complete')
  @Contract('POST /logistics/picking-orders/{pickingOrderId}:complete')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  async complete(
    @Req() request: Request,
    @Param('pickingOrderId', ParseIntPipe) pickingOrderId: number,
    @Body() body: PickingCompletionBody,
  ): Promise<PickingCompletionResult> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/picking-orders/{pickingOrderId}:complete');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) =>
      this.completions.complete(pickingOrderId, body, actor, transact));
  }
}
