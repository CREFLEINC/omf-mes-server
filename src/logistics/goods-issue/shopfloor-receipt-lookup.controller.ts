import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { ShopfloorReceiptLookup, ShopfloorReceiptLookupQuery, ShopfloorReceiptLookupService } from './shopfloor-receipt-lookup.service';

/** 생산창고 입고(M-01-09) 스캔 조회. `shopfloor-receipts/:id` 와 겹치지 않게 접두어를 짧게 잡는다. */
@Controller('logistics')
export class ShopfloorReceiptLookupController {
  constructor(private readonly lookups: ShopfloorReceiptLookupService) {}

  @Get('shopfloor-receipts\\:lookup')
  @Contract('GET /logistics/shopfloor-receipts:lookup')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  lookup(@Req() request: Request, @Query() query: ShopfloorReceiptLookupQuery): Promise<ShopfloorReceiptLookup> {
    return this.lookups.lookup(query, currentTerminal(request)?.plantId);
  }
}
