import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency';
import { ApprovalModule } from '../core/approval';
import { NumberingModule } from '../core/numbering';
import { SyncLease } from '../integration/erp/sync-lease';
import { DowntimeSummaryCalendarService } from '../maintenance/downtime/downtime-summary-calendar.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { ApprovalRequestController } from './approval/approval-request.controller';
import { ApprovalRequestService } from './approval/approval-request.service';
import { ApprovalRouteController } from './approval/approval-route.controller';
import { ApprovalRouteService } from './approval/approval-route.service';
import { AppUserController } from './access/app-user.controller';
import { AppUserService } from './access/app-user.service';
import { PermissionController } from './access/permission.controller';
import { AttachmentController, AttachmentRelinkController } from './attachment/attachment.controller';
import { AttachmentLinkService } from './attachment/attachment-link.service';
import { AttachmentUploadService } from './attachment/attachment-upload.service';
import { AttachmentService } from './attachment/attachment.service';
import { ClientEventController } from './client-event/client-event.controller';
import { DashboardAvailabilityService } from './dashboard/dashboard-availability.service';
import { DashboardEquipmentDetailController } from './dashboard/dashboard-equipment-detail.controller';
import { DashboardEquipmentDetailService } from './dashboard/dashboard-equipment-detail.service';
import { DashboardEquipmentService } from './dashboard/dashboard-equipment.service';
import { DashboardItemGroupDefectsController } from './dashboard/dashboard-item-group-defects.controller';
import { DashboardItemGroupDefectsService } from './dashboard/dashboard-item-group-defects.service';
import { DashboardQualityLotsController } from './dashboard/dashboard-quality-lots.controller';
import { DashboardQualityLotsService } from './dashboard/dashboard-quality-lots.service';
import { DashboardNonconformanceService } from './dashboard/dashboard-nonconformance.service';
import { DashboardQualityService } from './dashboard/dashboard-quality.service';
import { DashboardShipmentService } from './dashboard/dashboard-shipment.service';
import { DashboardSummaryService } from './dashboard/dashboard-summary.service';
import { DashboardController } from './dashboard/dashboard.controller';
import { DocumentIssueQueryService } from './document-issue/document-issue-query.service';
import { DocumentIssueReportService } from './document-issue/document-issue-report.service';
import { DocumentIssueSummaryService } from './document-issue/document-issue-summary.service';
import { DocumentIssueWriteService } from './document-issue/document-issue-write.service';
import { DocumentIssueRenditionService } from './document-issue/document-issue-rendition.service';
import { DocumentIssueController } from './document-issue/document-issue.controller';
import { PrinterQueryService } from './document-issue/printer-query.service';
import { PrinterController } from './document-issue/printer.controller';
import { LabelTargetController } from './label-target/label-target.controller';
import { LocationLabelTargetService } from './label-target/location-label-target.service';
import { ToolLabelTargetService } from './label-target/tool-label-target.service';
import { NIGHTLY_MAINTENANCE_LEASE, NightlyMaintenanceRunner } from './nightly-maintenance/nightly-maintenance.runner';
import { NoticeController } from './notice/notice.controller';
import { NoticeService } from './notice/notice.service';
import { NotificationDispatchController } from './notification/notification-dispatch.controller';
import { NotificationDispatchService } from './notification/notification-dispatch.service';
import { HandoverAlertSettingController } from './notification/handover-alert-setting.controller';
import { HandoverAlertSettingService } from './notification/handover-alert-setting.service';
import { HandoverAlertTypeController } from './notification/handover-alert-type.controller';
import { NotificationEventController } from './notification/notification-event.controller';
import { NotificationController } from './notification/notification.controller';
import { NotificationPreviewController } from './notification/notification-preview.controller';
import { NotificationPreviewService } from './notification/notification-preview.service';
import { NotificationSettingController } from './notification/notification-setting.controller';
import { NotificationSettingService } from './notification/notification-setting.service';
import { NotificationQueryService } from './notification/notification-query.service';
import { NotificationSubscriptionController } from './notification/notification-subscription.controller';
import { NotificationSubscriptionService } from './notification/notification-subscription.service';
import { NotificationWriteController } from './notification/notification-write.controller';
import { NotificationWriteService } from './notification/notification-write.service';
import { OperationPolicyController } from './policy/operation-policy.controller';
import { OperationPolicyService } from './policy/operation-policy.service';
import { RolePermissionService } from './access/role-permission.service';
import { RoleController } from './access/role.controller';
import { RoleService } from './access/role.service';
import { UserAssignmentService } from './access/user-assignment.service';
import { UserWorkerLinkService } from './access/user-worker-link.service';
import { MobileReleaseController } from './mobile-release/mobile-release.controller';
import { PendingCountsController } from './pending-counts/pending-counts.controller';
import { PendingCountsService } from './pending-counts/pending-counts.service';
import { PopReleaseController } from './pop-release/pop-release.controller';
import { TerminalWorkCountController } from './terminal-work/terminal-work-count.controller';
import { TerminalWorkCountService } from './terminal-work/terminal-work-count.service';

/**
 * 계약 최상위 경로 `/app` — 사용자·역할·권한, 알림, 공지, 첨부, 결재, 문서 발행.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 *
 * ⚠ 이름이 `AppModule` 이 아닌 이유는 Nest 루트 모듈(`src/app.module.ts`)과 부딪히기
 * 때문이다. 루트는 애플리케이션 전체이고 이쪽은 «도메인 하나»다.
 *
 * ⚠ `/app/sessions` 는 여기 있지 않다 — 인증 자신이라 `AuthModule` 이 소유한다.
 */
@Module({
  // AuthModule 이 CredentialService 를 내보낸다 — 내 비밀번호 변경이 그것을 쓴다.
  // ApprovalModule(core) 은 결재함의 「현재 단계」 판정이 :approve/:reject 와 같은
  // 함수여야 해서 끌어온다(I-1.md R-2).
  imports: [PrismaModule, IdempotencyModule, AuthModule, ApprovalModule, NumberingModule],
  controllers: [
    PermissionController,
    RoleController,
    AppUserController,
    AttachmentController,
    AttachmentRelinkController,
    DashboardController,
    DashboardQualityLotsController,
    DashboardItemGroupDefectsController,
    DashboardEquipmentDetailController,
    DocumentIssueController,
    PrinterController,
    OperationPolicyController,
    NoticeController,
    NotificationDispatchController,
    NotificationEventController,
    NotificationController,
    NotificationPreviewController,
    NotificationSettingController,
    HandoverAlertTypeController,
    HandoverAlertSettingController,
    TerminalWorkCountController,
    PendingCountsController,
    ClientEventController,
    LabelTargetController,
    MobileReleaseController,
    PopReleaseController,
    NotificationSubscriptionController,
    NotificationWriteController,
    ApprovalRouteController,
    ApprovalRequestController,
  ],
  providers: [
    RoleService,
    RolePermissionService,
    AppUserService,
    UserAssignmentService,
    UserWorkerLinkService,
    AttachmentService,
    AttachmentUploadService,
    AttachmentLinkService,
    DashboardSummaryService,
    DashboardAvailabilityService,
    DashboardEquipmentService,
    DashboardShipmentService,
    DashboardQualityService,
    DashboardNonconformanceService,
    DashboardQualityLotsService,
    DashboardItemGroupDefectsService,
    DashboardEquipmentDetailService,
    // 시간가동률의 계획 가동시간을 설비 비가동 집계와 같은 근무달력 해석으로 센다.
    DowntimeSummaryCalendarService,
    DocumentIssueQueryService,
    DocumentIssueReportService,
    DocumentIssueSummaryService,
    DocumentIssueWriteService,
    DocumentIssueRenditionService,
    PrinterQueryService,
    OperationPolicyService,
    NoticeService,
    NotificationDispatchService,
    NotificationQueryService,
    NotificationPreviewService,
    NotificationSettingService,
    HandoverAlertSettingService,
    TerminalWorkCountService,
    PendingCountsService,
    ToolLabelTargetService,
    LocationLabelTargetService,
    NotificationSubscriptionService,
    NotificationWriteService,
    ApprovalRouteService,
    ApprovalRequestService,
    // 새벽 유지 작업(성능 #1395 2단계) — 값이 없으면 돈다. 'false' 일 때만 끈다(W/O 자동 최종 마감과 같다).
    {
      provide: NightlyMaintenanceRunner,
      inject: [ConfigService, PrismaService],
      useFactory: (config: ConfigService, prisma: PrismaService): NightlyMaintenanceRunner =>
        new NightlyMaintenanceRunner(
          config.get<string>('NIGHTLY_MAINTENANCE_ENABLED') !== 'false', prisma, new SyncLease(prisma, NIGHTLY_MAINTENANCE_LEASE),
        ),
    },
  ],
})
export class AppDomainModule {}
