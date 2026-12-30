import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { RemainingItemsQuery, RemainingItemsView, PurchaseOrderRemainingItemsService } from './purchase-order-remaining-items.service';
import { plantQuery } from './purchase-order.controller';

/** 입하 예정 — 공급사의 남은 품목 합계. 라인 목록과 같이 화면 권한은 보지 않고, 단말은 PDA 만 자기 공장을 읽는다. */
@Controller('logistics')
export class PurchaseOrderRemainingItemsController {
  constructor(private readonly remaining: PurchaseOrderRemainingItemsService) {}

  @Get('purchase-order-lines\\:remaining-items')
  @Contract('GET /logistics/purchase-order-lines:remaining-items')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  get(@Req() request: Request, @Query() query: RemainingItemsQuery): Promise<RemainingItemsView> {
    return this.remaining.get(plantQuery(query, request));
  }
}
