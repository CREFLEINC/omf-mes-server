import { Body, Controller, Get, HttpStatus, Param, ParseIntPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent, runVersioned } from '../../common/master';
import {
  ItemProductionLineCreate,
  ItemProductionLineQuery,
  ItemProductionLineService,
  ItemProductionLineUpdate,
} from './item-production-line.service';

/** 품목-생산라인 연결. 화면은 `W-05-12` 생산라인 관리의 「생산 품목」 탭이다. */
@Controller('mdm/item-production-lines')
export class ItemProductionLineController {
  constructor(
    private readonly links: ItemProductionLineService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /mdm/item-production-lines')
  list(@Query() query: ItemProductionLineQuery): Promise<unknown> {
    return this.links.list(query);
  }

  @Post()
  @Contract('POST /mdm/item-production-lines')
  create(@Req() request: Request, @Body() body: ItemProductionLineCreate): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.links.create(body, currentSession(request)?.userId),
    );
  }

  @Put(':itemProductionLineId')
  @Contract('PUT /mdm/item-production-lines/{itemProductionLineId}')
  update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('itemProductionLineId', ParseIntPipe) id: number,
    @Body() body: ItemProductionLineUpdate,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'itemProductionLine', (version) =>
      this.links.update(id, version, body, currentSession(request)?.userId),
    );
  }
}
