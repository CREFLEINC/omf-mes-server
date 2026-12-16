import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { requireTerminal } from '../../logistics/product-lot-split/product-lot-split-view';
import { LotOqcLookupView, LotOqcQueryService } from './lot-oqc-query.service';

/** 생산 창고 OQC(POP P-04-11 · 사용자 결정 2026-12-16). 컬렉션 액션이라 접두어를 `quality` 에 둔다. */
@Controller('quality')
export class LotOqcController {
  constructor(private readonly queries: LotOqcQueryService) {}

  @Get('lot-oqc-inspections\\:lookup')
  @Contract('GET /quality/lot-oqc-inspections:lookup')
  lookup(@Req() request: Request, @Query('lotNo') lotNo: string): Promise<LotOqcLookupView> {
    return this.queries.lookup(lotNo, requireTerminal(request));
  }
}
