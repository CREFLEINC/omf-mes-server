import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import {
  DirectRegistrationLotList,
  DirectRegistrationLotQuery,
  DirectRegistrationLotQueryService,
} from './direct-registration-lot-query.service';

/** 직접 등록 LOT 라벨 목록(POP · omf-all-around#376). 라벨 발행은 `POST /app/document-issues` 를 그대로 쓴다. */
@Controller('inventory/stock-direct-registration-lots')
export class DirectRegistrationLotController {
  constructor(private readonly queries: DirectRegistrationLotQueryService) {}

  @Get()
  @Contract('GET /inventory/stock-direct-registration-lots')
  list(@Req() request: Request, @Query() query: DirectRegistrationLotQuery): Promise<DirectRegistrationLotList> {
    // 단말은 자기 공장만 — 범위 검사가 다른 공장 `plantId` 를 이미 막았다.
    const terminal = currentTerminal(request);
    return this.queries.list({ ...query, plantId: terminal === undefined ? Number(query.plantId) : Number(terminal.plantId) });
  }
}
