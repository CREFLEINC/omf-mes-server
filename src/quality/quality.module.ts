import { InspectionRequestPlanController } from './inspection/inspection-request-plan.controller';
import { InspectionRequestPlanService } from './inspection/inspection-request-plan.service';
import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency';
import { ApprovalModule } from '../core/approval';
import { DocumentStateModule } from '../core/document-state';
import { InspectionSheetModule } from '../core/inspection-sheet';
import { InventoryPostingModule } from '../core/inventory-posting';
import { LotRegistryModule, PutawayPendingNotifier } from '../core/lot';
import { MaterialIssueRepicker } from '../core/material-issue/repick';
import { NotificationCoreModule } from '../core/notification';
import { NumberingModule } from '../core/numbering';
import { PickingHandoverNotifier } from '../core/picking';
import { PrismaModule } from '../prisma/prisma.module';
import { WorkOrderHandoverNotifier } from '../production/work-order/work-order-handover';
import { DefectCodeProcessService } from './code/defect-code-process.service';
import { DefectCodeService } from './code/defect-code.service';
import { DefectCodeController } from './code/quality-code.controller';
import { ConcessionController } from './concession/concession.controller';
import { ConcessionWriteService } from './concession/concession-write.service';
import { DefectDistributionService } from './defect/defect-distribution.service';
import { DefectRecordController } from './defect/defect-record.controller';
import { DefectRecordService } from './defect/defect-record.service';
import { DefectRecordWriteService } from './defect/defect-record-write.service';
import { DispositionController } from './disposition/disposition.controller';
import { IncomingRejectionController } from './incoming-rejection/incoming-rejection.controller';
import { DispositionWriteService } from './disposition/disposition-write.service';
import { DispositionSortService } from './disposition/disposition-sort';
import { ReworkWorkOrderService } from './disposition/rework-work-order.service';
import { InspectionLevelController } from './inspection-level/inspection-level.controller';
import { InspectionLevelService } from './inspection-level/inspection-level.service';
import { InspectionPlanVersionController } from './inspection-plan/inspection-plan-version.controller';
import { InspectionPlanDrawingController } from './inspection-plan/inspection-plan-drawing.controller';
import { InspectionPlanDrawingService } from './inspection-plan/inspection-plan-drawing.service';
import { InspectionPlanVersionService } from './inspection-plan/inspection-plan-version.service';
import { InspectionPlanImportController } from './inspection-plan/inspection-plan-import.controller';
import { InspectionPlanReadinessController } from './inspection-plan/inspection-plan-readiness.controller';
import { InspectionPlanCopyService } from './inspection-plan/inspection-plan-copy.service';
import { InspectionPlanImportService } from './inspection-plan/inspection-plan-import.service';
import { InspectionPlanController } from './inspection-plan/inspection-plan.controller';
import { InspectionPlanService } from './inspection-plan/inspection-plan.service';
import { XrfMaterialController } from './xrf-material/xrf-material.controller';
import { XrfMaterialService } from './xrf-material/xrf-material.service';
import { InspectionSheetTemplateController } from './inspection-sheet-template/inspection-sheet-template.controller';
import { InspectionSheetTemplateService } from './inspection-sheet-template/inspection-sheet-template.service';
import { InspectionSheetController, InspectionSheetOpenController } from './inspection-sheet/inspection-sheet.controller';
import { InspectionSheetAccess } from './inspection-sheet/inspection-sheet-access';
import { InspectionSheetEntryService } from './inspection-sheet/inspection-sheet-entry.service';
import { InspectionSheetQueryService } from './inspection-sheet/inspection-sheet-query.service';
import { InspectionSheetSignService } from './inspection-sheet/inspection-sheet-sign.service';
import { InspectionConfirmService } from './inspection/inspection-confirm.service';
import { IqcRejectedHandoverNotifier } from './inspection/iqc-rejected-handover';
import { IqcRequestConfirmService } from './inspection/iqc-request-confirm.service';
import { InspectionRequestController } from './inspection/inspection-request.controller';
import { ManualInspectionController } from './inspection/manual-inspection.controller';
import { ManualInspectionEditService } from './inspection/manual-inspection-edit.service';
import { ManualInspectionService } from './inspection/manual-inspection.service';
import { InspectionHistoryService } from './inspection/inspection-history.service';
import { OqcLotController, OqcSerialController } from './inspection/oqc-serial.controller';
import { OqcSerialQueryService } from './inspection/oqc-serial-query.service';
import { InspectionRequestService } from './inspection/inspection-request.service';
import { InspectionResultController } from './inspection/inspection-result.controller';
import { InspectionResultQueryService } from './inspection/inspection-result-query.service';
import { InspectionResultWriteService } from './inspection/inspection-result-write.service';
import { LotOqcController } from './inspection/lot-oqc.controller';
import { ItemOqcSettingController } from './item-oqc-setting/item-oqc-setting.controller';
import { ItemOqcSettingService } from './item-oqc-setting/item-oqc-setting.service';
import { LotOqcQueryService } from './inspection/lot-oqc-query.service';
import { LotOqcCancelService } from './inspection/lot-oqc-cancel.service';
import { LotOqcAccountActor } from './inspection/lot-oqc-account-actor';
import { LotOqcRefillQueryService } from './inspection/lot-oqc-refill-query.service';
import { LotOqcWriteService } from './inspection/lot-oqc-write.service';
import { OqcLotResultService } from './inspection/oqc-lot-result.service';
import { InspectionMeasurementService } from './inspection/inspection-measurement.service';
import { InspectionSummaryController } from './inspection/inspection-summary.controller';
import { InspectionSummaryService } from './inspection/inspection-summary.service';
import { LotHoldCancelService } from './lot-hold/lot-hold-cancel.service';
import { LotHoldController } from './lot-hold/lot-hold.controller';
import { LotHoldQueryService } from './lot-hold/lot-hold-query.service';
import { LotHoldWriteService } from './lot-hold/lot-hold-write.service';
import { LotStatusController } from './lot-status/lot-status.controller';
import { LotStatusTransitionService } from './lot-status/lot-status-transition.service';
import { LotStatusService } from './lot-status/lot-status.service';
import { NonconformanceController } from './nonconformance/nonconformance.controller';
import { NonconformanceQueryService } from './nonconformance/nonconformance-query.service';
import { NonconformanceWriteService } from './nonconformance/nonconformance-write.service';

/**
 * 계약 최상위 경로 `/quality` — 검사기준·불량/원인코드·판정·부적합·특채·검사 의뢰·검사 결과 조회.
 * ⚠ 집계 2 + 측정치 2 는 **별도 컨트롤러**다(PR ⑤a·⑤b · R-18). `:confirm`(PR ④)이 LOT 세 표를 쓰므로 코어 둘
 * (`DocumentStateModule`·`LotRegistryModule`)을 함께 든다 — 도메인이 `trace` 를 직접 안 쓴다.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 */
@Module({
  imports: [
    PrismaModule,
    // AuthModule 이 JwtModule 을 내보낸다 — 단말 토큰이 세션과 같은 비밀키로 서명된다.
    AuthModule,
    IdempotencyModule,
    NumberingModule,
    ApprovalModule,
    DocumentStateModule,
    InventoryPostingModule,
    LotRegistryModule,
    InspectionSheetModule,
    // 재작업 W/O 발행이 인계 작업 알림(T9)을 같은 tx 에서 쓴다(omf-all-around#190).
    NotificationCoreModule,
  ],
  controllers: [
    DefectCodeController,
    InspectionPlanImportController, // `inspection-plans:import` — 리터럴 경로라 `:inspectionPlanId` 앞에 둔다.
    InspectionPlanReadinessController, // `inspection-plans:readiness` — 같은 까닭.
    ManualInspectionController, // `inspection-requests:manual` — 검사 수동 등록(사용자 결정 2026-12-15).
    InspectionPlanController,
    XrfMaterialController,
    InspectionSheetTemplateController,
    InspectionSheetController,
    InspectionSheetOpenController,
    InspectionPlanVersionController,
    InspectionPlanDrawingController,
    InspectionRequestController,
    InspectionRequestPlanController,
    OqcSerialController,
    OqcLotController,
    ItemOqcSettingController, // 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21).
    LotOqcController, // `lot-oqc-inspections:lookup` — 생산 창고 OQC(사용자 결정 2026-12-16).
    // ⭐ `InspectionResultController` 보다 «먼저» — 라우트가 등록 순서로 잡혀, 뒤에 두면
    //   `/summary`·`/defect-rate-trend` 가 `:inspectionResultId`(ParseIntPipe)에 먼저 걸려 400 이다.
    InspectionSummaryController,
    InspectionResultController,
    DefectRecordController,
    LotStatusController, // 리터럴 경로 셋(`lot-statuses`·`lot-status-summary`·`lot-status-transitions`) — 형제 파라미터 경로가 없어 순서 함정이 없다.
    LotHoldController, // `lot-holds`(목록) · `lot-holds/:lotHoldId`(상세) — 세그먼트 수가 달라 순서 함정이 없다.
    // `nonconformances`(목록 · I-21 PR ①a) · `nonconformances/:nonconformanceId`(상세 · ①b) ·
    // `disposition-candidates`(후보 목록 · PR ③ — `PrismaService` 원시 SQL, `candidates` ≠
    // `decisions` 라 아래 컨트롤러와 세그먼트가 달라 순서 함정이 없다 · §7-2).
    NonconformanceController,
    IncomingRejectionController,
    DispositionController, // `disposition-decisions`·`:dispositionDecisionId`(②a″)·`nonconformances/:nonconformanceId/disposition-decisions`(②b) — `PrismaService` 만 쓰고 별도 provider 가 없다.
    InspectionLevelController, // `item-inspection-levels`·`item-inspection-level-histories`(#64 · P-87) — 다른 세그먼트라 순서 함정이 없다.
    ConcessionController, // `concessions`·`concessions/:concessionId`(I-21 PR ⑤) — `PrismaService` 원시 SQL, 다른 세그먼트라 순서 함정이 없다. ⛔ 이 표는 writer 0 — 운영에서 목록이 늘 빈다(통보 089 §2).
  ],
  providers: [
    WorkOrderHandoverNotifier,
    DefectCodeService,
    DefectCodeProcessService,
    InspectionPlanService,
    XrfMaterialService,
    InspectionPlanImportService,
    InspectionPlanCopyService,
    InspectionSheetTemplateService,
    InspectionSheetEntryService,
    InspectionSheetAccess,
    InspectionSheetQueryService,
    InspectionSheetSignService,
    InspectionPlanVersionService,
    InspectionPlanDrawingService,
    InspectionRequestService,
    InspectionRequestPlanService,
    InspectionHistoryService,
    OqcSerialQueryService,
    ItemOqcSettingService,
    LotOqcQueryService,
    LotOqcAccountActor,
    LotOqcRefillQueryService,
    LotOqcWriteService,
    LotOqcCancelService,
    InspectionResultQueryService,
    InspectionResultWriteService,
    ManualInspectionService,
    ManualInspectionEditService,
    OqcLotResultService,
    InspectionConfirmService,
    IqcRejectedHandoverNotifier,
    PutawayPendingNotifier,
    IqcRequestConfirmService,
    InspectionSummaryService,
    InspectionMeasurementService,
    DefectRecordService,
    DefectRecordWriteService,
    PickingHandoverNotifier,
    MaterialIssueRepicker,
    DefectDistributionService,
    LotStatusService,
    LotStatusTransitionService,
    LotHoldCancelService,
    LotHoldQueryService,
    LotHoldWriteService,
    NonconformanceQueryService,
    NonconformanceWriteService,
    DispositionWriteService,
    DispositionSortService,
    ConcessionWriteService,
    ReworkWorkOrderService,
    InspectionLevelService,
  ],
})
export class QualityModule {}
