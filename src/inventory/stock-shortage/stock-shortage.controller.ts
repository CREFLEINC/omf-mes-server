import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import type { PagedResponse } from '../../common/pagination';
import type { components } from '../../contracts/logistics';
import { inventoryWriteActorOf } from '../inventory-write-actor';
import { assertTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import { StockShortageQuery, StockShortageQueryService } from './stock-shortage-query.service';
import { StockShortageService } from './stock-shortage.service';

type Schemas = components['schemas'];

/** PDA 「실재고 부족」 기록 · 취소 · 목록(사용자 승인 2027-01-01). */
@Controller('inventory')
export class StockShortageController {
  constructor(
    private readonly shortages: StockShortageService,
    private readonly queries: StockShortageQueryService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get('stock-shortages')
  @Contract('GET /inventory/stock-shortages')
  list(@Query() query: StockShortageQuery): Promise<PagedResponse<Schemas['StockShortageLine']>> {
    return this.queries.list(query);
  }

  @Post('stock-shortages')
  @Contract('POST /inventory/stock-shortages')
  @TerminalAccess(['MOBILE'], assertTerminalInventoryScope)
  record(@Req() request: Request, @Body() body: Schemas['StockShortageCreate']): Promise<Schemas['StockShortage']> {
    const actor = inventoryWriteActorOf(request, 'POST /inventory/stock-shortages');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.shortages.record(body, actor, transact), FAMILY_CONFLICT_CODE);
  }

  @Post('stock-shortages\\:cancel')
  @Contract('POST /inventory/stock-shortages:cancel')
  @TerminalAccess(['MOBILE'], assertTerminalInventoryScope)
  @HttpCode(HttpStatus.OK)
  cancel(@Req() request: Request, @Body() body: Schemas['StockShortageCancel']): Promise<Schemas['StockShortageCancelResult']> {
    const actor = inventoryWriteActorOf(request, 'POST /inventory/stock-shortages:cancel');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.shortages.cancel(body, actor, transact));
  }
}
