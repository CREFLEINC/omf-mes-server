import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { assertTerminalInventoryScope, currentTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import {
  BalanceQuery,
  BalanceResponse,
  InventoryBalanceService,
} from './inventory-balance.service';

/** 재고 잔액. 화면은 `W-01-07`(재고 현황)·`M-01-04`(현장 조회)가 함께 쓴다. */
@Controller('inventory/balances')
export class InventoryBalanceController {
  constructor(private readonly balances: InventoryBalanceService) {}

  @Get()
  @Contract('GET /inventory/balances')
  // POP 은 창고가 지정된 단말만 — 창고 POP 의 재고 조회 화면(P-06-02 · 사용자 결정 2026-12-02)이 읽는다.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalInventoryScope)
  list(@Req() request: Request, @Query() query: BalanceQuery): Promise<BalanceResponse> {
    return this.balances.list(query, currentTerminalInventoryScope(request)?.plantId);
  }
}
