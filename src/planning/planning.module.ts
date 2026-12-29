import { OrderPlanUnconfirmService } from './production-order/order-plan-unconfirm.service';
import { Module } from '@nestjs/common';

import { IdempotencyModule } from '../common/idempotency';
import { DocumentStateModule } from '../core/document-state';
import { NumberingModule } from '../core/numbering';
import { OutboxModule } from '../core/outbox';
import { PrismaModule } from '../prisma/prisma.module';
import { ProductionModule } from '../production/production.module';
import { RoutingOperationService } from './routing/routing-operation.service';
import { PlanProposalController } from './plan-proposal/plan-proposal.controller';
import { PlanProposalService } from './plan-proposal/plan-proposal.service';
import { BomController } from './bom/bom.controller';
import { BomService } from './bom/bom.service';
import { MaterialAvailabilityController } from './bom/material-availability.controller';
import { WhereUsedController } from './bom/where-used.controller';
import { AcknowledgeService } from './production-order/acknowledge.service';
import { AutoPlanService } from './production-order/auto-plan.service';
import { ProductionOrderController } from './production-order/production-order.controller';
import { InternalOrderLinkService } from './production-order/internal-order-link.service';
import { ProductionOrderCreateService } from './production-order/production-order-create.service';
import { ProductionOrderImportController } from './production-order/production-order-import.controller';
import { ProductionOrderImportSignal } from './production-order/production-order-import-signal';
import { ProductionOrderImportService } from './production-order/production-order-import.service';
import { ProductionOrderAuditService } from './production-order/production-order-audit.service';
import { ProductionOrderService } from './production-order/production-order.service';
import { ResyncService } from './production-order/resync.service';
import { PlanConfirmService } from './production-plan/plan-confirm.service';
import { ProductionPlanController } from './production-plan/production-plan.controller';
import { ProductionPlanService } from './production-plan/production-plan.service';
import { PlanReorderController } from './production-plan/plan-reorder.controller';
import { LineScheduleController } from './line-schedule/line-schedule.controller';
import { LineScheduleService } from './line-schedule/line-schedule.service';
import { PartRequirementController } from './part-requirement/part-requirement.controller';
import { PartRequirementService } from './part-requirement/part-requirement.service';
import { PartDistributeService } from './part-requirement/part-distribute.service';
import { PlanPostponeService } from './production-plan/postpone/plan-postpone.service';
import { RoutingRevisionService } from './routing/routing-revision.service';
import { RoutingController } from './routing/routing.controller';
import { RoutingService } from './routing/routing.service';
import { WorkingDayController } from './working-day/working-day.controller';

/**
 * 계약 최상위 경로 `/planning` — Routing·BOM·생산계획.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 */
@Module({
  // 편성 수정이 배포된 W/O 를 W/O 취소와 같이 정리한다(사용자 결정 2026-12-16).
  imports: [PrismaModule, IdempotencyModule, DocumentStateModule, NumberingModule, OutboxModule, ProductionModule],
  controllers: [RoutingController, BomController, ProductionPlanController, PlanReorderController, ProductionOrderController, ProductionOrderImportController, PlanProposalController, WorkingDayController, LineScheduleController, PartRequirementController, MaterialAvailabilityController, WhereUsedController],
  providers: [
    RoutingService,
    RoutingOperationService,
    RoutingRevisionService,
    BomService,
    ProductionPlanService,
    PlanConfirmService,
    PlanPostponeService,
    LineScheduleService,
    PartRequirementService,
    PartDistributeService,
    ProductionOrderService,
    ProductionOrderAuditService,
    ProductionOrderCreateService,
    ProductionOrderImportService,
    ProductionOrderImportSignal,
    InternalOrderLinkService,
    OrderPlanUnconfirmService,
    AutoPlanService,
    AcknowledgeService,
    ResyncService,
    PlanProposalService,
  ],
  // 추적 시스템 연동(`src/integration/tracking-system`)이 자동 W/O 의 계획을 세우고 확정한다 · 업로드 알림을 듣는다.
  exports: [ProductionPlanService, PlanConfirmService, ProductionOrderImportSignal],
})
export class PlanningModule {}
