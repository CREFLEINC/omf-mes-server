import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentTerminalInventoryScope } from '../../auth/terminal-inventory-scope';
import { Contract } from '../../common/contract';
import { HeavyRead } from '../../common/http/heavy-read';
import { MaterialStockResponse } from './material-stock-list';
import { MaterialStockQuery, MaterialStockService } from './material-stock.service';

/** 자재별 재고 목록 — 자재 재고 관리(W-01-07) · 창고 POP 재고 조회(P-06-02). */
@Controller('inventory/material-stocks')
export class MaterialStockController {
  constructor(private readonly stocks: MaterialStockService) {}

  @Get()
  @Contract('GET /inventory/material-stocks')
  @HeavyRead()
  list(@Req() request: Request, @Query() query: MaterialStockQuery): Promise<MaterialStockResponse> {
    return this.stocks.list(query, currentTerminalInventoryScope(request)?.plantId);
  }
}
