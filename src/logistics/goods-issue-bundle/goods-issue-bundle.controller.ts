import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { GoodsIssueBundleList, GoodsIssueBundleQuery, GoodsIssueBundleQueryService } from './goods-issue-bundle-query.service';

/** 묶음 라벨 목록(POP P-01-02 · 사용자 결정 2026-12-23). */
@Controller('logistics/goods-issue-bundles')
export class GoodsIssueBundleController {
  constructor(private readonly queries: GoodsIssueBundleQueryService) {}

  @Get()
  @Contract('GET /logistics/goods-issue-bundles')
  list(@Req() request: Request, @Query() query: GoodsIssueBundleQuery): Promise<GoodsIssueBundleList> {
    // 단말은 자기 공장만, 창고가 있는 단말은 그 창고 출고만 — 분할 LOT 라벨 목록과 같다.
    const terminal = currentTerminal(request);
    return this.queries.list({
      ...query,
      plantId: terminal === undefined ? Number(query.plantId) : Number(terminal.plantId),
      warehouseId: query.warehouseId === undefined ? undefined : Number(query.warehouseId),
      terminalWarehouseId: terminal?.warehouseId ?? null,
    });
  }
}
