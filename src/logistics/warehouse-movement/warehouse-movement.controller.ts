import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { MovementRange } from './movement-lines';
import { MovementItem, MovementQuery, WarehouseMovementQueryService } from './warehouse-movement-query.service';

/** 창고 간 수불 조회 — 웹 생산 창고 보충(W-02-12). */
@Controller('logistics/warehouse-movements')
export class WarehouseMovementController {
  constructor(private readonly movements: WarehouseMovementQueryService) {}

  @Get()
  @Contract('GET /logistics/warehouse-movements')
  // 창고 간 수불(관리웹 W-02-12) 조회 — 창고 POP 재고 조회(P-06-02)에서도 본다. 조회만, 창고가 지정된 POP 만(사용자 결정 2026-12-25).
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  list(@Query() query: MovementQuery): Promise<{ items: MovementItem[] }> {
    return this.movements.list(query);
  }

  @Get(':itemId')
  @Contract('GET /logistics/warehouse-movements/{itemId}')
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  detail(@Param('itemId', ParseIntPipe) itemId: number, @Query() query: MovementRange): Promise<{ item: MovementItem }> {
    return this.movements.detail(itemId, query);
  }
}
