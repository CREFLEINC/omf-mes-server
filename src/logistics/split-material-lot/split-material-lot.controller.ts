import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { assertTerminalMaterialLotScope } from '../terminal-access/terminal-material-lot-scope';
import { SplitMaterialLotList, SplitMaterialLotQuery, SplitMaterialLotQueryService } from './split-material-lot-query.service';

/** 분할 LOT 라벨 목록(POP P-01-02 · 피처 008). */
@Controller('logistics/split-material-lots')
export class SplitMaterialLotController {
  constructor(private readonly queries: SplitMaterialLotQueryService) {}

  @Get()
  @Contract('GET /logistics/split-material-lots')
  // 분할 LOT 라벨 목록(P-01-02 · 피처 008) — 공장 범위는 GET 규칙(질의 plantId = 단말 공장) 그대로다.
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  list(@Req() request: Request, @Query() query: SplitMaterialLotQuery): Promise<SplitMaterialLotList> {
    // 단말은 자기 공장만 — 범위 검사가 다른 공장 `plantId` 를 이미 막았다. 창고가 있는 단말은 그 창고 출고만(점검 26).
    const terminal = currentTerminal(request);
    return this.queries.list({
      ...query,
      plantId: terminal === undefined ? Number(query.plantId) : Number(terminal.plantId),
      warehouseId: query.warehouseId === undefined ? undefined : Number(query.warehouseId),
      pickingOrderId: query.pickingOrderId === undefined ? undefined : Number(query.pickingOrderId),
      terminalWarehouseId: terminal?.warehouseId ?? null,
    });
  }
}
