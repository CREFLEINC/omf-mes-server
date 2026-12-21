import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { InTransitQuery, InTransitService } from './in-transit.service';

/** 이동 중 재고 목록 — 웹 생산 창고 보충(W-02-12) · 재고 현황(W-01-07). */
@Controller('inventory/in-transit')
export class InTransitController {
  constructor(private readonly inTransit: InTransitService) {}

  @Get()
  @Contract('GET /inventory/in-transit')
  list(@Query() query: InTransitQuery): Promise<PagedResponse<unknown>> {
    return this.inTransit.list(query);
  }
}
