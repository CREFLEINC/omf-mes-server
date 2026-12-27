import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalInventoryScope, currentTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import { TransactionLineListService, TransactionLineQuery } from './transaction-line-list.service';

/** 수불 줄 목록 — 자재 재고 관리 · 제품 재고 관리(W-01-07)의 수불 이력 · 창고 POP 재고 조회(P-06-02). */
@Controller('inventory/transaction-lines')
export class TransactionLineListController {
  constructor(private readonly lines: TransactionLineListService) {}

  @Get()
  @Contract('GET /inventory/transaction-lines')
  // 창고가 지정된 POP 만 — 재고 조회 화면이 LOT 줄에서 최근 입출고를 펼쳐 본다(재고 조회 화면 개선 · 사용자 승인 2026-12-26).
  @TerminalAccess(['POP'], assertTerminalInventoryScope)
  list(@Req() request: Request, @Query() query: TransactionLineQuery): Promise<PagedResponse<unknown>> {
    return this.lines.list(query, currentTerminalInventoryScope(request)?.plantId);
  }
}
