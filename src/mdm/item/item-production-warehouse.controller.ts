import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ItemProductionWarehouseAssign, ItemProductionWarehouseService } from './item-production-warehouse.service';

/** 품목의 생산 창고 한 번에 정하기. 화면은 `W-06-05` 품목 · BOM 정보다. */
@Controller('mdm')
export class ItemProductionWarehouseController {
  constructor(
    private readonly links: ItemProductionWarehouseService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('item-production-warehouses\\:assign')
  @HttpCode(HttpStatus.OK)
  @Contract('POST /mdm/item-production-warehouses:assign')
  assign(@Req() request: Request, @Body() body: ItemProductionWarehouseAssign): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => this.links.assign(tx, body, currentSession(request)?.userId));
  }
}
