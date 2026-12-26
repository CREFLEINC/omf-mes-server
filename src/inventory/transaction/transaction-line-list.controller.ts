import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentTerminalInventoryScope } from '../../auth/terminal-inventory-scope';
import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { TransactionLineListService, TransactionLineQuery } from './transaction-line-list.service';

/** 수불 줄 목록 — 자재 재고 관리 · 제품 재고 관리(W-01-07)의 수불 이력 · 창고 POP 재고 조회(P-06-02). */
@Controller('inventory/transaction-lines')
export class TransactionLineListController {
  constructor(private readonly lines: TransactionLineListService) {}

  @Get()
  @Contract('GET /inventory/transaction-lines')
  list(@Req() request: Request, @Query() query: TransactionLineQuery): Promise<PagedResponse<unknown>> {
    return this.lines.list(query, currentTerminalInventoryScope(request)?.plantId);
  }
}
