import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { PagedResponse } from '../../common/pagination';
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
  list(@Req() request: Request, @Query() query: LineListContractQuery): Promise<PagedResponse<PurchaseOrderLineListRow>> {
    return this.lines.list(parseLineListQuery(plantQuery(query, request)));
  }
}
