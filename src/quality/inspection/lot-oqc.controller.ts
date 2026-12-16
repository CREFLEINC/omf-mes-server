import { Body, Controller, Get, HttpStatus, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentTerminalQualityWorkerId } from '../../auth/terminal-quality-write-scope';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LotOqcLookupView, LotOqcQueryService } from './lot-oqc-query.service';
import { LotOqcInspectionCreate, LotOqcInspectionView, LotOqcWriteService } from './lot-oqc-write.service';

/** 생산 창고 OQC(POP P-04-11 · 사용자 결정 2026-12-16). 컬렉션 액션이라 접두어를 `quality` 에 둔다. */
@Controller('quality')
export class LotOqcController {
  constructor(
    private readonly queries: LotOqcQueryService,
    private readonly writes: LotOqcWriteService,
  ) {}

  @Get('lot-oqc-inspections\\:lookup')
  @Contract('GET /quality/lot-oqc-inspections:lookup')
  lookup(@Req() request: Request, @Query('lotNo') lotNo: string): Promise<LotOqcLookupView> {
    return this.queries.lookup(lotNo, requireTerminal(request));
  }

  @Post('lot-oqc-inspections')
  @Contract('POST /quality/lot-oqc-inspections')
  create(@Req() request: Request, @Body() body: LotOqcInspectionCreate): Promise<LotOqcInspectionView> {
    const terminal = requireTerminal(request);
    const workerId = currentTerminalQualityWorkerId(request);
    const workerNo = request.header('X-Worker-No');
    const context = idempotencyContextOf(request, HttpStatus.CREATED, FAMILY_CONFLICT_CODE);
    if (workerId === undefined || workerNo === undefined) throw new UnauthorizedException('단말 작업자와 멱등 키가 필요합니다.');
    return this.writes.create(body, context, {
      workerId, workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId: context.key, operationKey: 'POST /quality/lot-oqc-inspections',
    });
  }
}
