import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { requireTerminal } from '../product-lot-split/product-lot-split-view';
import { assertTerminalMaterialLotScope } from '../terminal-access/terminal-material-lot-scope';
import { PrintLabelList, PrintLabelQuery, PrintLabelQueryService } from './print-label-query.service';

/** 출고 LOT 라벨 통합 목록 — 창고 POP 의 라벨 화면만 읽는다. */
@Controller('logistics/print-labels')
export class PrintLabelController {
  constructor(private readonly queries: PrintLabelQueryService) {}

  @Get()
  @Contract('GET /logistics/print-labels')
  // 위 세 목록을 합친 라벨 목록(사용자 승인 2026-12-26) — 공장은 서비스가 단말 공장으로 정한다. 창고가 지정된 단말은 자기 창고만.
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  list(@Req() request: Request, @Query() query: PrintLabelQuery): Promise<PrintLabelList> {
    return this.queries.list(query, requireTerminal(request));
  }
}
