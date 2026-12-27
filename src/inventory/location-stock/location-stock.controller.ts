import { Controller, Get, ParseIntPipe, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { assertTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import { LocationStockZoneList } from './location-stock-zones';
import { LocationStockQuery, LocationStockResponse, LocationStockService, StockedLocations } from './location-stock.service';

/** 위치별 재고 — 창고 POP 재고 조회(P-06-02)만 읽는다. 재고가 있는 위치 번호는 관리웹이 읽는다. */
@Controller('inventory')
export class LocationStockController {
  constructor(private readonly stocks: LocationStockService) {}

  @Get('location-stocks')
  @Contract('GET /inventory/location-stocks')
  // 창고가 지정된 POP 만 — 재고 조회 화면의 위치별 보기(사용자 승인 2026-12-26).
  @TerminalAccess(['POP'], assertTerminalInventoryScope)
  list(@Req() request: Request, @Query() query: LocationStockQuery): Promise<LocationStockResponse> {
    return this.stocks.list(query, requireTerminal(request).plantId);
  }

  @Get('location-stock-zones')
  @Contract('GET /inventory/location-stock-zones')
  @TerminalAccess(['POP'], assertTerminalInventoryScope)
  zones(@Req() request: Request, @Query() query: Pick<LocationStockQuery, 'warehouseId' | 'q'>): Promise<LocationStockZoneList> {
    requireTerminal(request);
    return this.stocks.zones(query);
  }

  @Get('stocked-locations')
  @Contract('GET /inventory/stocked-locations')
  stockedLocations(@Query('warehouseId', ParseIntPipe) warehouseId: number): Promise<StockedLocations> {
    return this.stocks.stockedLocations(warehouseId);
  }
}
