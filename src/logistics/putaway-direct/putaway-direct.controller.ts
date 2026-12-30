import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { PagedResponse } from '../../common/pagination';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { LocationCheckView, PendingLotListItem, PendingLotLookup, PendingLotQuery, PutawayDirectQueryService } from './putaway-direct.query.service';
import { PutawayDirectBody, PutawayDirectBulkBody, PutawayDirectBulkItem, PutawayDirectService, PutawayTemporaryBody } from './putaway-direct.service';
import { PutawayDirectResult } from './putaway-lots';

const PUTAWAY = 'POST /logistics/putaway-pending-lots/{lotId}:putaway';
const PUTAWAY_MANY = 'POST /logistics/putaway-pending-lots:putaway';
const PUTAWAY_TEMPORARY = 'POST /logistics/putaway-pending-lots/{lotId}:putaway-temporary';

/**
 * 적치 지시 없는 구매 입고 적치(피처 009 · omf-all-around#294) — 화면 M-01-05·M-01-07.
 * 단말은 단말 공장으로 고정한다(범위 검사가 다른 공장 `plantId` 를 이미 막았다).
 */
@Controller('logistics')
export class PutawayDirectController {
  constructor(private readonly queries: PutawayDirectQueryService, private readonly writes: PutawayDirectService) {}

  @Get('putaway-pending-lots')
  @Contract('GET /logistics/putaway-pending-lots')
  // 지시 없는 적치(피처 009) — LOT 은 단말 공장으로 서비스가 판정한다(다른 공장 LOT 은 이유 OTHER_PLANT 로 답한다).
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  list(@Req() request: Request, @Query() query: PendingLotQuery): Promise<PagedResponse<PendingLotListItem>> {
    const plantId = plantOf(request, query.plantId);
    if (plantId === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field: 'plantId', code: ERROR_CODE.REQUIRED, message: '공장이 필요합니다.' }]);
    }
    return this.queries.list(plantId, query, currentTerminal(request)?.warehouseId ?? null);
  }

  @Get('putaway-pending-lots\\:lookup')
  @Contract('GET /logistics/putaway-pending-lots:lookup')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  lookup(@Req() request: Request, @Query('lotNo') lotNo: string, @Query('plantId') plantId?: number): Promise<PendingLotLookup> {
    return this.queries.lookup(plantOf(request, plantId), lotNo);
  }

  @Get('putaway-pending-lots/:lotId/location-check')
  @Contract('GET /logistics/putaway-pending-lots/{lotId}/location-check')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  locationCheck(
    @Req() request: Request, @Param('lotId', ParseIntPipe) lotId: number, @Query('locationCode') locationCode: string,
  ): Promise<LocationCheckView> {
    return this.queries.locationCheck(plantOf(request, undefined), lotId, locationCode, currentTerminal(request)?.assignedWarehouseIds);
  }

  @Post('putaway-pending-lots/:lotId\\:putaway')
  @Contract(PUTAWAY)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  putaway(@Req() request: Request, @Param('lotId', ParseIntPipe) lotId: number, @Body() body: PutawayDirectBody): Promise<PutawayDirectResult> {
    return this.writes.putaway(request, lotId, body, logisticsWriteActorOf(request, PUTAWAY), plantOf(request, undefined));
  }

  @Post('putaway-pending-lots\\:putaway')
  @HttpCode(HttpStatus.OK)
  @Contract(PUTAWAY_MANY)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  putawayMany(@Req() request: Request, @Body() body: PutawayDirectBulkBody): Promise<{ results: PutawayDirectBulkItem[] }> {
    return this.writes.putawayMany(request, body, logisticsWriteActorOf(request, PUTAWAY_MANY), plantOf(request, undefined));
  }

  @Post('putaway-pending-lots/:lotId\\:putaway-temporary')
  @Contract(PUTAWAY_TEMPORARY)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  putawayTemporary(@Req() request: Request, @Param('lotId', ParseIntPipe) lotId: number, @Body() body: PutawayTemporaryBody): Promise<PutawayDirectResult> {
    return this.writes.putawayTemporary(request, lotId, body, logisticsWriteActorOf(request, PUTAWAY_TEMPORARY), plantOf(request, undefined));
  }
}

/** 단말이면 단말 공장, 세션이면 질의 공장(없으면 `null` — LOT 의 공장을 그대로 본다). */
export function plantOf(request: Request, queryPlantId: number | undefined): bigint | null {
  const terminal = currentTerminal(request);
  if (terminal !== undefined) return terminal.plantId;
  return queryPlantId === undefined ? null : BigInt(queryPlantId);
}
