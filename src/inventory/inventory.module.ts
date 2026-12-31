import { Module } from '@nestjs/common';

import { IdempotencyModule } from '../common/idempotency';
import { ApprovalModule } from '../core/approval';
import { DocumentStateModule } from '../core/document-state';
import { InventoryPostingModule } from '../core/inventory-posting';
import { LotRegistryModule } from '../core/lot';
import { NumberingModule } from '../core/numbering';
import { OutboxModule } from '../core/outbox';
import { PrismaModule } from '../prisma/prisma.module';
import { InventoryAdjustmentController } from './adjustment/inventory-adjustment.controller';
import { InventoryAdjustmentQueryService } from './adjustment/inventory-adjustment-query.service';
import { InventoryAdjustmentUpdateService } from './adjustment/inventory-adjustment-update.service';
import { InventoryAdjustmentService } from './adjustment/inventory-adjustment.service';
import { InventoryBalanceController } from './balance/inventory-balance.controller';
import { InventoryBalanceService } from './balance/inventory-balance.service';
import { InventoryCountController } from './count/inventory-count.controller';
import { DirectRegistrationLotController } from './direct-registration/direct-registration-lot.controller';
import { DirectRegistrationLotQueryService } from './direct-registration/direct-registration-lot-query.service';
import { StockDirectRegistrationBatchController } from './direct-registration/stock-direct-registration-batch.controller';
import { StockDirectRegistrationBatchService } from './direct-registration/stock-direct-registration-batch.service';
import { StockDirectRegistrationController } from './direct-registration/stock-direct-registration.controller';
import { StockDirectRegistrationQueryService } from './direct-registration/stock-direct-registration-query.service';
import { StockDirectRegistrationLinkService } from './direct-registration/stock-direct-registration-link.service';
import { StockDirectRegistrationService } from './direct-registration/stock-direct-registration.service';
import { InventoryCountCloseService } from './count/inventory-count-close.service';
import { InventoryCountCreateService } from './count/inventory-count-create.service';
import { InventoryCountQueryService } from './count/inventory-count-query.service';
import { InventoryCountUpdateService } from './count/inventory-count-update.service';
import { InventoryReservationController } from './balance/inventory-reservation.controller';
import { InventoryReservationService } from './balance/inventory-reservation.service';
import { InTransitController } from './in-transit/in-transit.controller';
import { InTransitService } from './in-transit/in-transit.service';
import { LocationStockController } from './location-stock/location-stock.controller';
import { LocationStockService } from './location-stock/location-stock.service';
import { MaterialStockController } from './material-stock/material-stock.controller';
import { MaterialStockService } from './material-stock/material-stock.service';
import { InventoryTransactionController } from './transaction/inventory-transaction.controller';
import { InventoryTransactionService } from './transaction/inventory-transaction.service';
import { TransactionLineListController } from './transaction/transaction-line-list.controller';
import { TransactionLineListService } from './transaction/transaction-line-list.service';
import { WarehouseInOutController } from './warehouse-in-out/warehouse-in-out.controller';
import { WarehouseInOutService } from './warehouse-in-out/warehouse-in-out.service';

/**
 * 계약 최상위 경로 `/inventory` — 원장 조회·실사·조정·취급단위.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 *
 * ⚠ 원장을 «쓰는» 것은 이 모듈이 아니라 `src/core/inventory-posting` 이다. 여기는
 * 그것이 남긴 것을 읽기만 한다.
 */
@Module({
  // ⛔ 코어는 «쓰는 것만» 배선한다 — 원장·상태기계는 `:post`(I-14 PR ④)가 데려왔다.
  imports: [
    PrismaModule,
    IdempotencyModule,
    NumberingModule,
    ApprovalModule,
    InventoryPostingModule,
    DocumentStateModule,
    // 재고 직접 등록(omf-all-around#376) — 반영이 LOT 을 만든다.
    LotRegistryModule,
    // 반영 뒤 ERP 문서 연결이 구매입고 · 생산입고를 적재한다(omf-all-around#383).
    OutboxModule,
  ],
  controllers: [
    InventoryTransactionController,
    TransactionLineListController,
    WarehouseInOutController,
    InTransitController,
    LocationStockController,
    MaterialStockController,
    InventoryBalanceController,
    InventoryReservationController,
    InventoryAdjustmentController,
    InventoryCountController,
    StockDirectRegistrationController,
    StockDirectRegistrationBatchController,
    DirectRegistrationLotController,
  ],
  providers: [
    InventoryTransactionService,
    TransactionLineListService,
    WarehouseInOutService,
    InTransitService,
    LocationStockService,
    MaterialStockService,
    InventoryBalanceService,
    InventoryReservationService,
    InventoryAdjustmentQueryService,
    InventoryAdjustmentService,
    InventoryAdjustmentUpdateService,
    InventoryCountQueryService,
    InventoryCountCloseService,
    InventoryCountCreateService,
    InventoryCountUpdateService,
    StockDirectRegistrationQueryService,
    DirectRegistrationLotQueryService,
    StockDirectRegistrationService,
    StockDirectRegistrationBatchService,
    StockDirectRegistrationLinkService,
  ],
})
export class InventoryModule {}
