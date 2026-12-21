import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { ItemProductionLineImportService, LinkImportInput, LinkImportView } from './item-production-line-import.service';

/** 품목-생산라인 연결 엑셀 일괄. ⛔ 컬렉션 액션(`…-imports:validate`)이라 접두어를 한 단계 위에 둔다. */
@Controller('mdm')
export class ItemProductionLineImportController {
  constructor(private readonly imports: ItemProductionLineImportService) {}

  @Post('item-production-line-imports\\:validate')
  @Contract('POST /mdm/item-production-line-imports:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Body() body: LinkImportInput): Promise<LinkImportView> {
    return this.imports.validate(body);
  }
}
