import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { MaterialStockResponse } from './material-stock-list';
import { MaterialStockQuery, MaterialStockService } from './material-stock.service';

/** 자재별 재고 목록 — 자재 재고 관리(W-01-07). */
@Controller('inventory/material-stocks')
export class MaterialStockController {
  constructor(private readonly stocks: MaterialStockService) {}

  @Get()
  @Contract('GET /inventory/material-stocks')
  list(@Query() query: MaterialStockQuery): Promise<MaterialStockResponse> {
    return this.stocks.list(query);
  }
}
