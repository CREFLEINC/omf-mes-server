import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { assertTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import { InOutQuery, WarehouseInOutService } from './warehouse-in-out.service';

/** 창고 입출고 내역 — PDA 재고 조회만 읽는다. */
@Controller('inventory/warehouse-in-outs')
export class WarehouseInOutController {
  constructor(private readonly inOuts: WarehouseInOutService) {}

  @Get()
  @Contract('GET /inventory/warehouse-in-outs')
  @TerminalAccess(['MOBILE'], assertTerminalInventoryScope)
  list(@Req() request: Request, @Query() query: InOutQuery): Promise<PagedResponse<unknown>> {
    return this.inOuts.list(query, requireTerminal(request).plantId);
  }
}
