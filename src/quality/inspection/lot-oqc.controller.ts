import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalContext, currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { FAMILY_CONFLICT_CODE } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import type { TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { TerminalAccess } from '../../auth/terminal-access';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { assertTerminalQualityReadScope } from '../terminal-access/terminal-quality-read-scope';
import { assertTerminalQualityWriteScope, currentTerminalQualityWorkerId } from '../terminal-access/terminal-quality-write-scope';
import { LotOqcLookupView, LotOqcQueryService } from './lot-oqc-query.service';
import { LotOqcRefillCandidateView, LotOqcRefillQueryService } from './lot-oqc-refill-query.service';
import { LotOqcAccountActor } from './lot-oqc-account-actor';
import { LotOqcCancelService, LotOqcCancelView } from './lot-oqc-cancel.service';
import { LotOqcInspectionCreate, LotOqcInspectionView, LotOqcWriteService } from './lot-oqc-write.service';

const CREATE = 'POST /quality/lot-oqc-inspections';
const CANCEL = 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel';

/** 생산 창고 OQC(POP P-04-11 · 사용자 결정 2026-12-16). 컬렉션 액션이라 접두어를 `quality` 에 둔다. */
@Controller('quality')
export class LotOqcController {
  constructor(
    private readonly queries: LotOqcQueryService,
    private readonly writes: LotOqcWriteService,
    private readonly accounts: LotOqcAccountActor,
    private readonly cancels: LotOqcCancelService,
    private readonly refills: LotOqcRefillQueryService,
  ) {}

  @Get('lot-oqc-inspections\\:lookup')
  @Contract('GET /quality/lot-oqc-inspections:lookup')
  // 생산 창고 OQC(P-04-11 · 사용자 결정 2026-12-16) — 공장은 서비스가 단말 공장으로 건다(다른 공장 LOT 은 404).
  @TerminalAccess(['POP'], assertTerminalQualityReadScope)
  lookup(@Req() request: Request, @Query('lotNo') lotNo: string): Promise<LotOqcLookupView> {
    return this.queries.lookup(lotNo, requireTerminal(request));
  }

  /** 불량을 뺀 자리를 채울 LOT(사용자 결정 2026-12-25) — POP 단말만. LOT 이 단말 공장의 것인지는 단말 품질 읽기 범위가 본다. */
  @Get('lot-oqc-inspections\\:refill-candidates')
  @Contract('GET /quality/lot-oqc-inspections:refill-candidates')
  // 불량을 뺀 자리를 채울 LOT(사용자 결정 2026-12-25) — 가져올 LOT 은 서비스가 단말 공장으로 건다.
  @TerminalAccess(['POP'], assertTerminalQualityReadScope)
  refillCandidates(
    @Req() request: Request,
    @Query('lotId', ParseIntPipe) lotId: number,
    @Query('removalLocationId', new ParseIntPipe({ optional: true })) removalLocationId?: number,
    @Query('lotNo') lotNo?: string,
  ): Promise<{ items: LotOqcRefillCandidateView[] }> {
    return this.refills.candidates({ lotId, removalLocationId, lotNo }, requireTerminal(request));
  }

  /** POP 단말, 또는 관리웹 계정(사용자 결정 2026-12-21 — OQC 검사 관리 W-04-03 에서 LOT 의뢰를 판정한다). */
  @Post('lot-oqc-inspections')
  @Contract(CREATE)
  @TerminalAccess(['POP'], assertTerminalQualityWriteScope)
  async create(@Req() request: Request, @Body() body: LotOqcInspectionCreate): Promise<LotOqcInspectionView> {
    const context = idempotencyContextOf(request, HttpStatus.CREATED, FAMILY_CONFLICT_CODE);
    const terminal = currentTerminal(request);
    if (terminal === undefined) {
      const session = currentSession(request);
      if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
      return this.writes.create(body, context, await this.accounts.actorOf(body.lotId, session, request.header('X-Worker-No')));
    }
    const actor = terminalActorOf(request, terminal, context.key, CREATE);
    return this.writes.create(body, context, { plantId: terminal.plantId, workerId: actor.workerId, terminal: actor });
  }

  /** 실수로 저장한 판정의 취소(사용자 결정 2026-12-25) — POP 단말만. */
  @Post('lot-oqc-inspections/:inspectionResultId\\:cancel')
  @Contract(CANCEL)
  @TerminalAccess(['POP'], assertTerminalQualityWriteScope)
  @HttpCode(HttpStatus.OK)
  cancel(@Req() request: Request, @Param('inspectionResultId', ParseIntPipe) inspectionResultId: number): Promise<LotOqcCancelView> {
    const terminal = currentTerminal(request);
    if (terminal === undefined) {
      throw new ContractException(HttpStatus.FORBIDDEN, [
        { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: 'OQC 판정은 POP 에서만 취소할 수 있습니다.' },
      ]);
    }
    const context = idempotencyContextOf(request, HttpStatus.OK, FAMILY_CONFLICT_CODE);
    return this.cancels.cancel(BigInt(inspectionResultId), context, terminalActorOf(request, terminal, context.key, CANCEL));
  }
}

/** 단말 품질 쓰기 범위가 확인해 둔 작업자. */
function terminalActorOf(request: Request, terminal: TerminalContext, correlationId: string, operationKey: string): TerminalWorkerAuditActor {
  const workerId = currentTerminalQualityWorkerId(request);
  const workerNo = request.header('X-Worker-No');
  if (workerId === undefined || workerNo === undefined) throw new UnauthorizedException('단말 작업자와 멱등 키가 필요합니다.');
  return { workerId, workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId, operationKey };
}
