import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { TransactionLineListService, TransactionLineQuery } from './transaction-line-list.service';

/** 수불 줄 목록 — 자재 재고 관리 · 제품 재고 관리(W-01-07)의 수불 이력. */
@Controller('inventory/transaction-lines')
export class TransactionLineListController {
  constructor(private readonly lines: TransactionLineListService) {}

  @Get()
  @Contract('GET /inventory/transaction-lines')
  list(@Query() query: TransactionLineQuery): Promise<PagedResponse<unknown>> {
    return this.lines.list(query);
  }
}
