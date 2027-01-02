import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency';
import { ApprovalModule } from '../core/approval';
import { DocumentStateModule, DocumentStateService } from '../core/document-state';
import { InventoryPostingModule } from '../core/inventory-posting';
import { IqcHandoverNotifier, LotRegistryModule, PutawayPendingNotifier } from '../core/lot';
import { NotificationCoreModule } from '../core/notification';
import { NumberingModule, NumberingService } from '../core/numbering';
import { OutboxModule } from '../core/outbox';
import { MaterialIssueReleaser } from '../core/material-issue/release-request';
import { MaterialIssueRepicker } from '../core/material-issue/repick';
import { ReplenishmentCreator } from '../core/material-issue/replenishment-create';
import { PickingHandoverNotifier } from '../core/picking';
import { CustomsLookupModule } from '../integration/erp/customs-lookup.module';
import { SyncLease } from '../integration/erp/sync-lease';
import { PrismaService } from '../prisma/prisma.service';
import {
  MATERIAL_ISSUE_RELEASE_LEASE,
  MaterialIssueReleaseRunner,
} from './material-issue-request/material-issue-release.runner';
import { PrismaModule } from '../prisma/prisma.module';
import { LogisticsHandoverNotifier } from './logistics-handover';
import { InboundLotController } from './inbound-lot/inbound-lot.controller';
import { INBOUND_LOT_AUTO_CLOSE_LEASE, InboundLotAutoCloseRunner } from './inbound-lot/inbound-lot-auto-close.runner';
import { INBOUND_LOT_AUTO_FINALIZE_LEASE, InboundLotAutoFinalizeRunner } from './inbound-lot/inbound-lot-auto-finalize.runner';
import { InboundLotCloseService } from './inbound-lot/inbound-lot-close';
import { InboundLotCloseBulkService } from './inbound-lot/inbound-lot-close-bulk';
import { InboundLotReopenService } from './inbound-lot/inbound-lot-reopen.service';
import { InboundLotAllocationService } from './inbound-lot/inbound-lot-allocation.service';
import { InboundLotReplacementService } from './inbound-lot/inbound-lot-replacement.service';
import { InboundLotFinalizeService } from './inbound-lot/inbound-lot-finalize.service';
import { InboundLotLotsService } from './inbound-lot/inbound-lot-lots.service';
import { InboundLotQueryService } from './inbound-lot/inbound-lot-query.service';
import { InboundLotReceiveService } from './inbound-lot/inbound-lot-receive.service';
import { InboundLotSplitService } from './inbound-lot/inbound-lot-split.service';
import { MaterialLotBatchController } from './material-lot-batch/material-lot-batch.controller';
import { MaterialLotBatchQueryService } from './material-lot-batch/material-lot-batch-query.service';
import { MaterialLotBatchService } from './material-lot-batch/material-lot-batch.service';
import { MaterialLotPairService } from './material-lot-batch/material-lot-pair.service';
import { MaterialLotPurchaseOrderService } from './material-lot-batch/material-lot-purchase-order.service';
import { MaterialLotDivideService } from './material-lot-batch/material-lot-divide.service';
import { MaterialLotReviseService } from './material-lot-batch/material-lot-revise.service';
import { MaterialLotTabService } from './material-lot-batch/material-lot-tab.service';
import { DocumentProgressModule } from './document-progress/document-progress.module';
import { ProductLotSplitModule } from './product-lot-split/product-lot-split.module';
import { GoodsIssueController } from './goods-issue/goods-issue.controller';
import { PrintLabelController } from './print-label/print-label.controller';
import { PrintLabelQueryService } from './print-label/print-label-query.service';
import { GoodsIssueBundleController } from './goods-issue-bundle/goods-issue-bundle.controller';
import { GoodsIssueBundleQueryService } from './goods-issue-bundle/goods-issue-bundle-query.service';
import { SplitMaterialLotController } from './split-material-lot/split-material-lot.controller';
import { SplitMaterialLotQueryService } from './split-material-lot/split-material-lot-query.service';
import { GoodsIssueQueryService } from './goods-issue/goods-issue-query.service';
import { GoodsIssueUpdateService } from './goods-issue/goods-issue-update.service';
import { GoodsIssueService } from './goods-issue/goods-issue.service';
import { GoodsReceiptLineListController } from './goods-receipt/goods-receipt-line-list.controller';
import { GoodsReceiptLineListService } from './goods-receipt/goods-receipt-line-list.service';
import { GoodsReceiptController } from './goods-receipt/goods-receipt.controller';
import { ReceiptDefaultsController } from './goods-receipt/receipt-defaults.controller';
import { ReceiptDefaultsService } from './goods-receipt/receipt-defaults.service';
import { GoodsReceiptService } from './goods-receipt/goods-receipt.service';
import { InboundReceiptQueryService } from './inbound-receipt/inbound-receipt-query.service';
import {
  InboundReceiptController,
  InboundReceiptLineListController,
  InboundReceiptPerLineController,
  InboundReceiptSplitController,
} from './inbound-receipt/inbound-receipt.controller';
import { InboundAllocationController } from './inbound-receipt/inbound-allocation.controller';
import { InboundAllocationService } from './inbound-receipt/inbound-allocation.service';
import { InboundReceiptLineListService } from './inbound-receipt/inbound-receipt-line-list.service';
import { InboundReceiptPerLineService } from './inbound-receipt/inbound-receipt-per-line.service';
import { InboundReceiptSplitService } from './inbound-receipt/inbound-receipt-split.service';
import { InboundReceiptUpdateService } from './inbound-receipt/inbound-receipt-update.service';
import { InboundReceiptService } from './inbound-receipt/inbound-receipt.service';
import { InboundVarianceController } from './inbound-receipt/inbound-variance.controller';
import { InboundVarianceService } from './inbound-receipt/inbound-variance.service';
import { MaterialIssueRequestController } from './material-issue-request/material-issue-request.controller';
import { MaterialIssueRequestEditController } from './material-issue-request/material-issue-request-edit.controller';
import { MaterialIssueRequestEditService } from './material-issue-request/material-issue-request-edit.service';
import { FreeStockService } from './material-issue-request/free-stock.service';
import { PlannedStockService } from './material-issue-request/planned-stock.service';
import { PlannedManualRequestCreator } from './material-issue-request/manual-request-planned';
import { MaterialIssueRequestQueryService } from './material-issue-request/material-issue-request-query.service';
import { MaterialIssueRequestService } from './material-issue-request/material-issue-request.service';
import { MaterialIssueShortageService } from './material-issue-request/shortage.service';
import { PickingController } from './picking/picking.controller';
import { ReplenishmentArrivalController } from './replenishment/replenishment-arrival.controller';
import { ReplenishmentArrivalService } from './replenishment/replenishment-arrival.service';
import { ReplenishmentRunController } from './replenishment/replenishment-run.controller';
import { ReplenishmentRunService } from './replenishment/replenishment-run.service';
import { ReplenishmentExecution } from './replenishment/replenishment-execution';
import { REPLENISHMENT_LEASE, ReplenishmentRunner } from './replenishment/replenishment.runner';
import { ReplenishmentItemController } from './replenishment/replenishment-item.controller';
import { ReplenishmentItemService } from './replenishment/replenishment-item.service';
import { ReplenishmentRequestController } from './replenishment/replenishment-request.controller';
import { ReplenishmentRequestService } from './replenishment/replenishment-request.service';
import { MaterialIssueReleaseSettingController } from './material-issue-request/material-issue-release-setting.controller';
import { MaterialIssueReleaseSettingService } from './material-issue-request/material-issue-release-setting.service';
import { ReplenishmentSettingController } from './replenishment/replenishment-setting.controller';
import { ReplenishmentSettingService } from './replenishment/replenishment-setting.service';
import { PickItemService } from './picking/pick-item.service';
import { PickingPickService } from './picking/picking-pick.service';
import { PickingUnpickLotsService } from './picking/picking-unpick-lots.service';
import { PickingIssueScanService } from './picking/picking-issue-scan.service';
import { PickingZoneService } from './picking/picking-zone.service';
import { PickingQueryService } from './picking/picking-query.service';
import { PickLotService } from './picking/whole-lot/pick-lot.service';
import { PickingCompletionService } from './picking/whole-lot/completion.service';
import { PutawayCompleteService } from './putaway/putaway-complete.service';
import { PickingCartController } from './picking/picking-cart.controller';
import { PickingCartService } from './picking/picking-cart.service';
import { PickingCartIssueService } from './goods-issue/picking-cart-issue.service';
import { PickUnitController } from './picking/pick-unit.controller';
import { PickUnitService } from './picking/pick-unit.service';
import { PutawayDirectController } from './putaway-direct/putaway-direct.controller';
import { PutawayDirectQueryService } from './putaway-direct/putaway-direct.query.service';
import { PutawayDirectService } from './putaway-direct/putaway-direct.service';
import { PutawayRecordController } from './putaway-record/putaway-record.controller';
import { PutawayRecordService } from './putaway-record/putaway-record.service';
import { PutawayTaskController } from './putaway/putaway-task.controller';
import { PutawayTaskService } from './putaway/putaway-task.service';
import { InboundProgressService } from './purchase-order/inbound-progress.service';
import { InboundStageCountController } from './purchase-order/inbound-stage-count.controller';
import { PurchaseOrderQueryService } from './purchase-order/purchase-order-query.service';
import { PurchaseOrderLineListController } from './purchase-order/purchase-order-line-list.controller';
import { PurchaseOrderLineListService } from './purchase-order/purchase-order-line-list.service';
import { PurchaseOrderRemainingItemsController } from './purchase-order/purchase-order-remaining-items.controller';
import { PurchaseOrderRemainingItemsService } from './purchase-order/purchase-order-remaining-items.service';
import { PurchaseOrderController } from './purchase-order/purchase-order.controller';
import { PurchaseOrderService } from './purchase-order/purchase-order.service';
import { RecycleEntryController } from './recycle-entry/recycle-entry.controller';
import { RecycleEntryService } from './recycle-entry/recycle-entry.service';
import { SalesOrderQueryService } from './sales-order/sales-order-query.service';
import { SalesOrderController } from './sales-order/sales-order.controller';
import { ShipmentLineListController } from './shipment/shipment-line-list.controller';
import { ShipmentLineListService } from './shipment/shipment-line-list.service';
import { ShipmentQueryService } from './shipment/shipment-query.service';
import { ShipmentController } from './shipment/shipment.controller';
import { ShipmentCancelService } from './shipment/shipment-cancel.service';
import { LocationMoveController } from './location-move/location-move.controller';
import { LocationMoveService } from './location-move/location-move.service';
import { StockReinstatementController } from './stock-reinstatement/stock-reinstatement.controller';
import { StockReinstatementService } from './stock-reinstatement/stock-reinstatement.service';
import { ShipmentConfirmService } from './shipment/shipment-confirm.service';
import { ShipmentService } from './shipment/shipment.service';
import { ShipmentLotPickService } from './shipment-request/shipment-lot-pick.service';
import { ShipmentLotReplaceService } from './shipment-request/shipment-lot-replace.service';
import { ShipmentLotCodeService } from './shipment-request/shipment-lot-code.service';
import { ShipmentLotUnpickService } from './shipment-request/shipment-lot-unpick.service';
import { ShipmentCompletionService } from './shipment-request/shipment-completion.service';
import { ShipmentRequestLotController } from './shipment-request/shipment-request-lot.controller';
import { ShipmentRequestQueryService } from './shipment-request/shipment-request-query.service';
import { ShipmentRequestController } from './shipment-request/shipment-request.controller';
import { ShipmentRequestService } from './shipment-request/shipment-request.service';
import { ShopfloorReceiptController } from './shopfloor-receipt/shopfloor-receipt.controller';
import { ShopfloorReceiptLookupController } from './goods-issue/shopfloor-receipt-lookup.controller';
import { ShopfloorReceiptLookupService } from './goods-issue/shopfloor-receipt-lookup.service';
import { ShopfloorReceiptQueryService } from './shopfloor-receipt/shopfloor-receipt-query.service';
import { ShopfloorReceiptService } from './shopfloor-receipt/shopfloor-receipt.service';
import { ShopfloorReceiptCancelService } from './shopfloor-receipt/shopfloor-receipt-cancel.service';
import { MovementDifferenceController } from './warehouse-movement/movement-difference.controller';
import { MovementDifferenceService } from './warehouse-movement/movement-difference.service';
import { MaterialReadinessQueryService } from './material-readiness/material-readiness-query.service';
import { MaterialReadinessRequestService } from './material-readiness/material-readiness-request.service';
import { MaterialReadinessController } from './material-readiness/material-readiness.controller';
import { WarehouseMovementDocumentQueryService } from './warehouse-movement/warehouse-movement-document-query.service';
import { WarehouseMovementDocumentController } from './warehouse-movement/warehouse-movement-document.controller';
import { WarehouseMovementQueryService } from './warehouse-movement/warehouse-movement-query.service';
import { WarehouseMovementController } from './warehouse-movement/warehouse-movement.controller';
import { RepickService } from './material-issue-request/repick.service';
import { StockTransferQueryService } from './stock-transfer/stock-transfer-query.service';
import { StockTransferService } from './stock-transfer/stock-transfer.service';
import { StockTransferController } from './stock-transfer/stock-transfer.controller';
import { IqcRejectedHandoverNotifier } from '../quality/inspection/iqc-rejected-handover';
import { InterPlantReplacementService } from './stock-transfer/interplant-replacement.service';
import { ReturnedDefectService } from './stock-transfer/returned-defect';
import { TransferArrivalIqcService } from './stock-transfer/transfer-arrival-iqc';
import { TransferArriveService } from './stock-transfer/transfer-arrive.service';
import { TransferDispatchCancelController } from './stock-transfer/transfer-dispatch-cancel.controller';
import { TransferDispatchCancelService } from './stock-transfer/transfer-dispatch-cancel.service';

/**
 * 계약 최상위 경로 `/logistics` — 입하·출고·적치·이동·출하·P/O 요청.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 */
@Module({
  // ⭐ 원장 코어가 처음 물리는 자리다 — 입고가 재고를 «쓰는» 첫 도메인이다.
  imports: [
    PrismaModule,
    IdempotencyModule,
    InventoryPostingModule,
    NumberingModule,
    ApprovalModule,
    DocumentStateModule,
    // ⭐ 출하 확정(I-23)이 ERP 송신을 적재한다 — 물류가 아웃박스를 쓰는 첫 자리다.
    OutboxModule,
    LotRegistryModule,
    DocumentProgressModule,
    // 생산 LOT 수량 분리(피처 013 · omf-all-around#303).
    ProductLotSplitModule,
    // 인계 작업 알림(omf-all-around#190) — 입고·이동·출고 요청·출하지시·출하가 같은 tx 에서 알림을 쓴다.
    NotificationCoreModule,
    // 계약 밖 경로(입하 초과분)가 가드 밖이라 세션을 직접 푼다.
    AuthModule,
    // 입하 LOT 최종 마감이 외자 P/O 라인의 통관번호를 ERP 에 묻는다(사용자 결정 2026-12-14).
    CustomsLookupModule,
  ],
  controllers: [
    MovementDifferenceController,
    WarehouseMovementController,
    WarehouseMovementDocumentController,
    MaterialReadinessController,
    MaterialLotBatchController,
    InboundLotController,
    GoodsIssueController,
    SplitMaterialLotController,
    GoodsIssueBundleController,
    PrintLabelController,
    ReplenishmentItemController,
    ReplenishmentRunController,
    ReplenishmentArrivalController,
    ReplenishmentSettingController,
    MaterialIssueReleaseSettingController,
    ReplenishmentRequestController,
    GoodsReceiptController,
    ReceiptDefaultsController,
    GoodsReceiptLineListController,
    PickingController,
    PutawayTaskController,
    PickUnitController,
    PickingCartController,
    PutawayDirectController,
    PutawayRecordController,
    PurchaseOrderController,
    PurchaseOrderLineListController,
    PurchaseOrderRemainingItemsController,
    InboundStageCountController,
    SalesOrderController,
    ShipmentRequestController,
    ShipmentRequestLotController,
    ShipmentController,
    ShipmentLineListController,
    StockReinstatementController,
    LocationMoveController,
    InboundReceiptController,
    InboundReceiptLineListController,
    InboundReceiptPerLineController,
    InboundReceiptSplitController,
    InboundAllocationController,
    InboundVarianceController,
    MaterialIssueRequestController,
    MaterialIssueRequestEditController,
    RecycleEntryController,
    ShopfloorReceiptController,
    ShopfloorReceiptLookupController,
    StockTransferController,
    TransferDispatchCancelController,
  ],
  providers: [
    MaterialLotBatchService,
    MaterialLotBatchQueryService,
    MaterialLotTabService,
    MaterialLotPairService,
    MaterialLotPurchaseOrderService,
    MaterialLotReviseService,
    MaterialLotDivideService,
    InboundLotReceiveService,
    InboundLotLotsService,
    InboundLotQueryService,
    InboundLotCloseService,
    InboundLotCloseBulkService,
    InboundLotReopenService,
    InboundLotSplitService,
    InboundLotAllocationService,
    InboundLotReplacementService,
    InboundLotFinalizeService,
    LogisticsHandoverNotifier,
    PickingHandoverNotifier,
    MaterialIssueReleaser,
    MaterialIssueRepicker,
    RepickService,
    // 출고 작업일 00:00 자동 배포(피처 003) — 운영 서버에서 MATERIAL_ISSUE_RELEASE_ENABLED=true 여야 돈다(확정 항목 7).
    {
      provide: MaterialIssueReleaseRunner,
      inject: [ConfigService, PrismaService, MaterialIssueReleaser, NumberingService],
      useFactory: (
        config: ConfigService,
        prisma: PrismaService,
        releaser: MaterialIssueReleaser,
        numbering: NumberingService,
      ): MaterialIssueReleaseRunner =>
        new MaterialIssueReleaseRunner(
          config.get<string>('MATERIAL_ISSUE_RELEASE_ENABLED') === 'true',
          prisma,
          new SyncLease(prisma, MATERIAL_ISSUE_RELEASE_LEASE),
          releaser,
          numbering,
        ),
    },
    // 생산 창고 자동 보충 지금 실행(관리웹) — 러너와 같은 창고 한 개 실행이다. 환경값과 상관없이 쓴다.
    {
      provide: ReplenishmentExecution,
      inject: [PrismaService, DocumentStateService, PickingHandoverNotifier, NumberingService],
      useFactory: (
        prisma: PrismaService,
        documentState: DocumentStateService,
        pickingNotices: PickingHandoverNotifier,
        numbering: NumberingService,
      ): ReplenishmentExecution => new ReplenishmentExecution(prisma, new ReplenishmentCreator(documentState, pickingNotices), numbering),
    },
    // 생산 창고 자동 보충(피처 004) — 운영 서버에서 REPLENISHMENT_ENABLED=true 여야 돈다(research R-13).
    {
      provide: ReplenishmentRunner,
      inject: [ConfigService, PrismaService, DocumentStateService, PickingHandoverNotifier, NumberingService],
      useFactory: (
        config: ConfigService,
        prisma: PrismaService,
        documentState: DocumentStateService,
        pickingNotices: PickingHandoverNotifier,
        numbering: NumberingService,
      ): ReplenishmentRunner =>
        new ReplenishmentRunner(
          config.get<string>('REPLENISHMENT_ENABLED') === 'true',
          prisma,
          new SyncLease(prisma, REPLENISHMENT_LEASE),
          new ReplenishmentCreator(documentState, pickingNotices),
          numbering,
        ),
    },
    // 입하 LOT 날짜 자동 마감(피처 005 · research R-21) — FR-045 가 늘 켜짐을 요구해 값이 없으면 돈다. 'false' 일 때만 끈다.
    {
      provide: InboundLotAutoCloseRunner,
      inject: [ConfigService, PrismaService, InboundLotCloseService, NumberingService],
      useFactory: (
        config: ConfigService,
        prisma: PrismaService,
        closer: InboundLotCloseService,
        numbering: NumberingService,
      ): InboundLotAutoCloseRunner =>
        new InboundLotAutoCloseRunner(
          config.get<string>('INBOUND_LOT_AUTO_CLOSE_ENABLED') !== 'false',
          prisma,
          new SyncLease(prisma, INBOUND_LOT_AUTO_CLOSE_LEASE),
          closer,
          numbering,
        ),
    },
    // 입하 LOT 자동 최종 마감(client#3172) — 공장 정책을 켠 공장만 돈다. 값이 'false' 면 전체를 끈다.
    {
      provide: InboundLotAutoFinalizeRunner,
      inject: [ConfigService, PrismaService, InboundLotFinalizeService],
      useFactory: (config: ConfigService, prisma: PrismaService, finalizer: InboundLotFinalizeService): InboundLotAutoFinalizeRunner =>
        new InboundLotAutoFinalizeRunner(
          config.get<string>('INBOUND_LOT_AUTO_FINALIZE_ENABLED') !== 'false',
          prisma,
          new SyncLease(prisma, INBOUND_LOT_AUTO_FINALIZE_LEASE),
          finalizer,
        ),
    },
    IqcHandoverNotifier,
    PutawayPendingNotifier,
    GoodsIssueQueryService,
    SplitMaterialLotQueryService,
    GoodsIssueBundleQueryService,
    PrintLabelQueryService,
    GoodsIssueService,
    GoodsIssueUpdateService,
    GoodsReceiptService,
    GoodsReceiptLineListService,
    ReceiptDefaultsService,
    PickItemService,
    PickingPickService,
    PickingUnpickLotsService,
    PickingIssueScanService,
    PickingZoneService,
    PickingQueryService,
    PickLotService,
    PickingCompletionService,
    PutawayCompleteService,
    PutawayTaskService,
    PickUnitService,
    PickingCartService,
    PickingCartIssueService,
    PutawayDirectQueryService,
    PutawayDirectService,
    PutawayRecordService,
    PurchaseOrderService,
    PurchaseOrderQueryService,
    PurchaseOrderLineListService,
    PurchaseOrderRemainingItemsService,
    InboundProgressService,
    SalesOrderQueryService,
    ShipmentLotPickService,
    ShipmentLotReplaceService,
    ShipmentLotCodeService,
    ShipmentLotUnpickService,
    ShipmentCompletionService,
    ShipmentRequestQueryService,
    ShipmentRequestService,
    ShipmentQueryService,
    ShipmentLineListService,
    ShipmentService,
    ShipmentConfirmService,
    ShipmentCancelService,
    StockReinstatementService,
    LocationMoveService,
    InboundReceiptService,
    InboundReceiptQueryService,
    InboundReceiptUpdateService,
    InboundReceiptLineListService,
    InboundReceiptPerLineService,
    InboundReceiptSplitService,
    InboundAllocationService,
    InboundVarianceService,
    MaterialIssueRequestQueryService,
    MaterialIssueRequestEditService,
    PlannedStockService,
    FreeStockService,
    PlannedManualRequestCreator,
    ReplenishmentItemService,
    ReplenishmentRunService,
    ReplenishmentArrivalService,
    ReplenishmentSettingService,
    MaterialIssueReleaseSettingService,
    ReplenishmentRequestService,
    MaterialIssueShortageService,
    MaterialIssueRequestService,
    RecycleEntryService,
    ShopfloorReceiptQueryService,
    ShopfloorReceiptLookupService,
    ShopfloorReceiptService,
    ShopfloorReceiptCancelService,
    MovementDifferenceService,
    WarehouseMovementQueryService,
    WarehouseMovementDocumentQueryService,
    MaterialReadinessQueryService,
    MaterialReadinessRequestService,
    StockTransferQueryService,
    StockTransferService,
    TransferArriveService,
    TransferDispatchCancelService,
    TransferArrivalIqcService,
    ReturnedDefectService,
    InterPlantReplacementService,
    // 반송 도착이 보낸 공장에 불합격 인계 알림을 낸다 — 상태가 없는 알림 도우미라 품질 모듈과 따로 세운다.
    IqcRejectedHandoverNotifier,
  ],
})
export class LogisticsModule {}
