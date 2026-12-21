import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { MovementRange } from './movement-lines';
import { MovementItem, MovementQuery, WarehouseMovementQueryService } from './warehouse-movement-query.service';

/** 창고 간 수불 조회 — 웹 생산 창고 보충(W-02-12). */
@Controller('logistics/warehouse-movements')
export class WarehouseMovementController {
  constructor(private readonly movements: WarehouseMovementQueryService) {}

  @Get()
  @Contract('GET /logistics/warehouse-movements')
  list(@Query() query: MovementQuery): Promise<{ items: MovementItem[] }> {
    return this.movements.list(query);
  }

  @Get(':itemId')
  @Contract('GET /logistics/warehouse-movements/{itemId}')
  detail(@Param('itemId', ParseIntPipe) itemId: number, @Query() query: MovementRange): Promise<{ item: MovementItem }> {
    return this.movements.detail(itemId, query);
  }
}
