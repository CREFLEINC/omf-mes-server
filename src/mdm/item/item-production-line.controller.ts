import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { ItemProductionLineQuery, ItemProductionLineService } from './item-production-line.service';

/** 품목-생산라인 연결. 화면은 `W-05-12` 생산라인 관리의 「생산 품목」 탭이다. */
@Controller('mdm/item-production-lines')
export class ItemProductionLineController {
  constructor(private readonly links: ItemProductionLineService) {}

  @Get()
  @Contract('GET /mdm/item-production-lines')
  list(@Query() query: ItemProductionLineQuery): Promise<unknown> {
    return this.links.list(query);
  }
}
