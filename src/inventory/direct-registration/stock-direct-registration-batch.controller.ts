import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { BatchInput, BatchLineView } from './stock-direct-registration-batch-rules';
import { StockDirectRegistrationBatchService, StockDirectRegistrationBatchView } from './stock-direct-registration-batch.service';

/**
 * 재고 직접 등록 엑셀 묶음(omf-all-around#495) — 자재 · 제품 재고 관리의 「재고 직접 등록」 탭.
 * ⛔ 컬렉션 액션(`…-batches:validate`)이라 접두어를 한 단계 위(`inventory`)에 둔다(`MoldImportController` 와 같은 이유).
 */
@Controller('inventory')
export class StockDirectRegistrationBatchController {
  constructor(
    private readonly batches: StockDirectRegistrationBatchService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('stock-direct-registration-batches\\:validate')
  @Contract('POST /inventory/stock-direct-registration-batches:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Body() body: BatchInput): Promise<{ lineCount: number; errorLineCount: number; lines: BatchLineView[] }> {
    return this.batches.validate(body);
  }

  /** [상신] — 묶음 · 등록 N건 · 결재 요청 1건을 한 번에 만든다. */
  @Post('stock-direct-registration-batches')
  @Contract('POST /inventory/stock-direct-registration-batches')
  create(@Req() request: Request, @Body() body: BatchInput): Promise<StockDirectRegistrationBatchView> {
    const appUserId = userOf(request);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.batches.create(body, appUserId, transact));
  }

  @Get('stock-direct-registration-batches/:stockDirectRegistrationBatchId')
  @Contract('GET /inventory/stock-direct-registration-batches/{stockDirectRegistrationBatchId}')
  get(
    @Req() request: Request,
    @Param('stockDirectRegistrationBatchId', ParseIntPipe) id: number,
  ): Promise<StockDirectRegistrationBatchView> {
    return this.batches.get(id, userOf(request));
  }
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
