import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LocationStockZoneList } from '../../inventory/location-stock/location-stock-zones';
import { assertTerminalAppReadScope } from '../terminal-access/terminal-app-read-scope';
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
  // 라벨 발행 대상 목록(사용자 승인 2026-12-26) — 금형/설비는 서비스가 단말 공장으로 좁힌다.
  @TerminalAccess(['POP'], assertTerminalAppReadScope)
  toolTargets(@Req() request: Request, @Query() query: ToolLabelTargetQuery): Promise<ToolLabelTargetPage> {
    return this.tools.list(query, requireTerminal(request).plantId);
  }

  @Get('location-label-targets')
  @Contract('GET /app/location-label-targets')
  @TerminalAccess(['POP'], assertTerminalAppReadScope)
  locationTargets(@Req() request: Request, @Query() query: LocationLabelTargetQuery): Promise<LocationLabelTargetPage> {
    return this.locations.list(query, requireTerminal(request).plantId);
  }

  @Get('location-label-zones')
  @Contract('GET /app/location-label-zones')
  @TerminalAccess(['POP'], assertTerminalAppReadScope)
  locationZones(@Req() request: Request, @Query() query: LocationLabelZoneQuery): Promise<LocationStockZoneList> {
    requireTerminal(request);
    return this.locations.zones(query);
  }
}
