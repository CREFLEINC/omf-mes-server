import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { assertTerminalMaterialLotScope } from '../../logistics/terminal-access/terminal-material-lot-scope';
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
  // 직접 등록 LOT 라벨 목록(omf-all-around#376) — 공장 범위(GET 규칙). 창고가 지정된 단말은 자기 창고만(사용자 결정 2026-12-15).
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  list(@Req() request: Request, @Query() query: DirectRegistrationLotQuery): Promise<DirectRegistrationLotList> {
    // 단말은 자기 공장만 — 범위 검사가 다른 공장 `plantId` 와 창고 단말의 다른 창고 `warehouseId` 를 이미 막았다.
    const terminal = currentTerminal(request);
    if (terminal === undefined) return this.queries.list({ ...query, plantId: Number(query.plantId) });
    // 창고 POP 은 공정 플래그와 무관하게 늘 자기 창고만 본다(사용자 결정 2026-12-15).
    const warehouseId = terminal.warehouseId ?? null;
    return this.queries.list({
      ...query, plantId: Number(terminal.plantId), ...(warehouseId === null ? {} : { warehouseId: Number(warehouseId) }),
    });
  }
}
