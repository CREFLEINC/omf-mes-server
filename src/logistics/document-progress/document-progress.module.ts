import { Module } from '@nestjs/common';

import { IdempotencyModule } from '../../common/idempotency';
import { ApprovalModule } from '../../core/approval';
import { DocumentStateModule } from '../../core/document-state';
import { InventoryPostingModule } from '../../core/inventory-posting';
import { NumberingModule } from '../../core/numbering';
import { OutboxModule } from '../../core/outbox';
import { PrismaModule } from '../../prisma/prisma.module';
import { CancelEligibilityService } from './cancel-eligibility.service';
import { DocumentCancelExecuteService } from './document-cancel-execute.service';
import { DocumentCancelService } from './document-cancel.service';
import { DocumentLineQueryService } from './document-line-query.service';
import { DocumentProgressController } from './document-progress.controller';
import { DocumentProgressQueryService } from './document-progress-query.service';
import { DocumentTypeRegistryChecker } from './document-type-registry';
import { IssueDirectCancelController } from './issue-direct-cancel.controller';
import { IssueDirectCancelService } from './issue-direct-cancel.service';
import { IssueRegisteredCancelController } from './issue-registered-cancel.controller';
import { IssueRegisteredCancelService } from './issue-registered-cancel.service';

/**
 * 물류 문서 진행현황 — 조회 2건과 취소 2건이 «같은 판정 함수»를 쓴다(I-5.md §4-1).
 * 판정 서비스는 Prisma 를 받지 않는다 — 호출자가 연 `tx` 로만 돈다. 부팅 대조만 Prisma 를 쓴다.
 * 취소 요청·실행은 코어 넷(승인·채번·상태기계·재고 posting)에만 기댄다 — 입하·입고·출고 도메인
 * service 는 안 부른다.
 */
@Module({
  imports: [
    PrismaModule,
    IdempotencyModule,
    ApprovalModule,
    NumberingModule,
    DocumentStateModule,
    InventoryPostingModule,
    OutboxModule,
  ],
  controllers: [DocumentProgressController, IssueDirectCancelController, IssueRegisteredCancelController],
  providers: [
    CancelEligibilityService,
    DocumentCancelService,
    DocumentCancelExecuteService,
    IssueDirectCancelService,
    IssueRegisteredCancelService,
    DocumentTypeRegistryChecker,
    DocumentProgressQueryService,
    DocumentLineQueryService,
  ],
  exports: [CancelEligibilityService],
})
export class DocumentProgressModule {}
