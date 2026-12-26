import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LocationStockQuery, LocationStockResponse, LocationStockService } from './location-stock.service';

/** 위치별 재고 — 창고 POP 재고 조회(P-06-02)만 읽는다. */
@Controller('inventory')
export class LocationStockController {
  constructor(private readonly stocks: LocationStockService) {}

  @Get('location-stocks')
  @Contract('GET /inventory/location-stocks')
  list(@Req() request: Request, @Query() query: LocationStockQuery): Promise<LocationStockResponse> {
    return this.stocks.list(query, requireTerminal(request).plantId);
  }
}
