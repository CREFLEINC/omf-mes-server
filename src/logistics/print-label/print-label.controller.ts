import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { requireTerminal } from '../product-lot-split/product-lot-split-view';
import { PrintLabelList, PrintLabelQuery, PrintLabelQueryService } from './print-label-query.service';

/** 출고 LOT 라벨 통합 목록 — 창고 POP 의 라벨 화면만 읽는다. */
@Controller('logistics/print-labels')
export class PrintLabelController {
  constructor(private readonly queries: PrintLabelQueryService) {}

  @Get()
  @Contract('GET /logistics/print-labels')
  list(@Req() request: Request, @Query() query: PrintLabelQuery): Promise<PrintLabelList> {
    return this.queries.list(query, requireTerminal(request));
  }
}
