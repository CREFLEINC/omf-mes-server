import { Body, Controller, Get, HttpStatus, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { userOf } from '../replenishment/replenishment-item.controller';
import { MaterialReadinessRequestService, ReadinessRequestBody } from './material-readiness-request.service';
import { MaterialReadinessQueryService, ReadinessQuery } from './material-readiness-query.service';

/** W/O별 · 자재별 자재 준비 — 웹 생산 창고 보충(W-02-12). */
@Controller('logistics/material-readiness')
export class MaterialReadinessController {
  constructor(
    private readonly readiness: MaterialReadinessQueryService,
    private readonly requests: MaterialReadinessRequestService,
    private readonly idempotency: IdempotencyService,
  ) {}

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

  @Post('requests')
  @Contract('POST /logistics/material-readiness/requests')
  request(@Req() request: Request, @Body() body: ReadinessRequestBody): Promise<{ issueRequestNos: string[]; requestedItemCount: number }> {
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () => this.requests.create(body, appUserId));
  }
}
