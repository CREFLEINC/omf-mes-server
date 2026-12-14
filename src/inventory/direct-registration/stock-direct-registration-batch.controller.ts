import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { BatchInput, BatchLineView } from './stock-direct-registration-batch-rules';
import { StockDirectRegistrationBatchService } from './stock-direct-registration-batch.service';

/**
 * 재고 직접 등록 엑셀 묶음(omf-all-around#495) — 자재 · 제품 재고 관리의 「재고 직접 등록」 탭.
 * ⛔ 컬렉션 액션(`…-batches:validate`)이라 접두어를 한 단계 위(`inventory`)에 둔다(`MoldImportController` 와 같은 이유).
 */
@Controller('inventory')
export class StockDirectRegistrationBatchController {
  constructor(private readonly batches: StockDirectRegistrationBatchService) {}

  @Post('stock-direct-registration-batches\\:validate')
  @Contract('POST /inventory/stock-direct-registration-batches:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Body() body: BatchInput): Promise<{ lineCount: number; errorLineCount: number; lines: BatchLineView[] }> {
    return this.batches.validate(body);
  }
}
