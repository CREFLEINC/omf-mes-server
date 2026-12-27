import { Controller, Get, Query } from '@nestjs/common';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { MovementDocumentQuery, WarehouseMovementDocumentQueryService } from './warehouse-movement-document-query.service';

/** 창고 간 수불 전표별 목록 — 웹 생산 창고 보충(W-02-12). 품목 상세(`warehouse-movements/{itemId}`)와 주소가 겹치지 않게 따로 둔다. */
@Controller('logistics/warehouse-movement-documents')
export class WarehouseMovementDocumentController {
  constructor(private readonly documents: WarehouseMovementDocumentQueryService) {}

  @Get()
  @Contract('GET /logistics/warehouse-movement-documents')
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  list(@Query() query: MovementDocumentQuery): ReturnType<WarehouseMovementDocumentQueryService['list']> {
    return this.documents.list(query);
  }
}
