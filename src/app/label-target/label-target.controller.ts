import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LocationStockZoneList } from '../../inventory/location-stock/location-stock-zones';
import { LocationLabelTargetPage, LocationLabelTargetQuery, LocationLabelTargetService, LocationLabelZoneQuery } from './location-label-target.service';
import { ToolLabelTargetPage, ToolLabelTargetQuery, ToolLabelTargetService } from './tool-label-target.service';

/** 라벨 발행 대상 목록 — POP 의 라벨 발행 화면만 읽는다. */
@Controller('app')
export class LabelTargetController {
  constructor(
    private readonly tools: ToolLabelTargetService,
    private readonly locations: LocationLabelTargetService,
  ) {}

  @Get('tool-label-targets')
  @Contract('GET /app/tool-label-targets')
  toolTargets(@Req() request: Request, @Query() query: ToolLabelTargetQuery): Promise<ToolLabelTargetPage> {
    return this.tools.list(query, requireTerminal(request).plantId);
  }

  @Get('location-label-targets')
  @Contract('GET /app/location-label-targets')
  locationTargets(@Req() request: Request, @Query() query: LocationLabelTargetQuery): Promise<LocationLabelTargetPage> {
    return this.locations.list(query, requireTerminal(request).plantId);
  }

  @Get('location-label-zones')
  @Contract('GET /app/location-label-zones')
  locationZones(@Req() request: Request, @Query() query: LocationLabelZoneQuery): Promise<LocationStockZoneList> {
    requireTerminal(request);
    return this.locations.zones(query);
  }
}
