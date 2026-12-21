import { Body, Controller, Get, HttpStatus, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { currentTerminal } from '../../auth/terminal-context';
import { currentTerminalQualityWorkerId } from '../../auth/terminal-quality-write-scope';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LotOqcLookupView, LotOqcQueryService } from './lot-oqc-query.service';
import { LotOqcAccountActor } from './lot-oqc-account-actor';
import { LotOqcInspectionCreate, LotOqcInspectionView, LotOqcWriteService } from './lot-oqc-write.service';

/** 생산 창고 OQC(POP P-04-11 · 사용자 결정 2026-12-16). 컬렉션 액션이라 접두어를 `quality` 에 둔다. */
@Controller('quality')
export class LotOqcController {
  constructor(
    private readonly queries: LotOqcQueryService,
    private readonly writes: LotOqcWriteService,
    private readonly accounts: LotOqcAccountActor,
  ) {}

  @Get('lot-oqc-inspections\\:lookup')
  @Contract('GET /quality/lot-oqc-inspections:lookup')
  lookup(@Req() request: Request, @Query('lotNo') lotNo: string): Promise<LotOqcLookupView> {
    return this.queries.lookup(lotNo, requireTerminal(request));
  }

  /** POP 단말, 또는 관리웹 계정(사용자 결정 2026-12-21 — OQC 검사 관리 W-04-03 에서 LOT 의뢰를 판정한다). */
  @Post('lot-oqc-inspections')
  @Contract('POST /quality/lot-oqc-inspections')
  async create(@Req() request: Request, @Body() body: LotOqcInspectionCreate): Promise<LotOqcInspectionView> {
    const context = idempotencyContextOf(request, HttpStatus.CREATED, FAMILY_CONFLICT_CODE);
    const terminal = currentTerminal(request);
    if (terminal === undefined) {
      const session = currentSession(request);
      if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
      return this.writes.create(body, context, await this.accounts.actorOf(body.lotId, session, request.header('X-Worker-No')));
    }
    const workerId = currentTerminalQualityWorkerId(request);
    const workerNo = request.header('X-Worker-No');
    if (workerId === undefined || workerNo === undefined) throw new UnauthorizedException('단말 작업자와 멱등 키가 필요합니다.');
    return this.writes.create(body, context, {
      plantId: terminal.plantId, workerId,
      terminal: { workerId, workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId: context.key, operationKey: 'POST /quality/lot-oqc-inspections' },
    });
  }
}
