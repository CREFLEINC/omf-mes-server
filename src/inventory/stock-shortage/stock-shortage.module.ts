import { Module } from '@nestjs/common';

import { IdempotencyModule } from '../../common/idempotency';
import { StockShortageController } from './stock-shortage.controller';
import { StockShortageQueryService } from './stock-shortage-query.service';
import { StockShortageService } from './stock-shortage.service';

/** PDA 「실재고 부족」 — `InventoryModule` 에 넣으면 두 폴더가 서로 불러 따로 둔다(`module-cycles.spec.ts`). */
@Module({
  imports: [IdempotencyModule],
  controllers: [StockShortageController],
  providers: [StockShortageService, StockShortageQueryService],
})
export class StockShortageModule {}
