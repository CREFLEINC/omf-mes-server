import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { MaterialReadinessQueryService, ReadinessQuery } from './material-readiness-query.service';

/** W/O별 · 자재별 자재 준비 — 웹 생산 창고 보충(W-02-12). */
@Controller('logistics/material-readiness')
export class MaterialReadinessController {
  constructor(private readonly readiness: MaterialReadinessQueryService) {}

  @Get('work-orders')
  @Contract('GET /logistics/material-readiness/work-orders')
  workOrders(@Query() query: ReadinessQuery): ReturnType<MaterialReadinessQueryService['workOrders']> {
    return this.readiness.workOrders(query);
  }

  @Get('items')
  @Contract('GET /logistics/material-readiness/items')
  items(@Query() query: ReadinessQuery): ReturnType<MaterialReadinessQueryService['items']> {
    return this.readiness.items(query);
  }
}
