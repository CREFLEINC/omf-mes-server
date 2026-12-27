import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { LineListContractQuery, parseLineListQuery } from './purchase-order-line-list';
import { PurchaseOrderLineListRow, PurchaseOrderLineListService } from './purchase-order-line-list.service';
import { plantQuery } from './purchase-order.controller';

/**
 * 입하 예정 — 구매발주 라인 목록(장부 P-78 · #741). 화면은 관리웹 W-01-09 와 PDA 입하 M-01-01.
 * 화면 권한은 보지 않는다 — 계약에 403 이 없어 로그인만 본다(같은 화면의 발주 목록과 같다).
 */
@Controller('logistics/purchase-order-lines')
export class PurchaseOrderLineListController {
  constructor(private readonly lines: PurchaseOrderLineListService) {}

  @Get()
  @Contract('GET /logistics/purchase-order-lines')
  // PDA 입하가 공급사의 남은 품목을 품목 코드·이름째 읽는다(사용자 결정 2026-12-25) — 발주 목록처럼 공장으로만 거르고 단말 창고는 보지 않는다.
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  list(@Req() request: Request, @Query() query: LineListContractQuery): Promise<PagedResponse<PurchaseOrderLineListRow>> {
    return this.lines.list(parseLineListQuery(plantQuery(query, request)));
  }
}
