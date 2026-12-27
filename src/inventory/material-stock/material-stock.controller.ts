import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { HeavyRead } from '../../common/http/heavy-read';
import { assertTerminalInventoryScope, currentTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import { MaterialStockResponse } from './material-stock-list';
import { MaterialStockQuery, MaterialStockService } from './material-stock.service';

/** 자재별 재고 목록 — 자재 재고 관리(W-01-07) · 창고 POP 재고 조회(P-06-02). */
@Controller('inventory/material-stocks')
export class MaterialStockController {
  constructor(private readonly stocks: MaterialStockService) {}

  @Get()
  @Contract('GET /inventory/material-stocks')
  // 창고가 지정된 POP 만 — 재고 조회 화면이 완제품별 자재 재고를 본다(omf-mes-client#2758 · 사용자 결정 2026-12-25).
  @TerminalAccess(['POP'], assertTerminalInventoryScope)
  @HeavyRead()
  list(@Req() request: Request, @Query() query: MaterialStockQuery): Promise<MaterialStockResponse> {
    return this.stocks.list(query, currentTerminalInventoryScope(request)?.plantId);
  }
}
