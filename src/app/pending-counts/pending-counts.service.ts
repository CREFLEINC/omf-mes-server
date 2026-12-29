import { Injectable } from '@nestjs/common';

import type { Session } from '../../auth/session.types';
import { omitEmpty } from '../../common/http/omit-empty';
import { hasOperationPermission } from '../../common/permissions';
import { needsCheckIds } from '../../logistics/inbound-lot/inbound-lot-auto-finalize-status';
import { finalizableIds } from '../../logistics/inbound-lot/inbound-lot-finalizable';
import { PrismaService } from '../../prisma/prisma.service';
import { inspectionRequestListWhere } from '../../quality/inspection/inspection-request.service';
import { ApprovalRequestService } from '../approval/approval-request.service';
import { NotificationQueryService } from '../notification/notification-query.service';

export interface PendingCountsQuery {
  iqcPlantIds?: number[];
  inboundFinalizePlantId?: number;
}

/** 계약 `PendingCounts` — 볼 권한이 없는 항목은 키가 없다. */
export interface PendingCounts {
  iqc?: number;
  pqc?: number;
  oqc?: number;
  inboundFinalize?: number;
  inboundNeedsCheck?: number;
  approvalMyTurn?: number;
  approvalRequested?: number;
  unreadNotifications: number;
}

/** 관리웹 메뉴 배지(계약 `GET /app/pending-counts`). ⭐ 배지 수 = 그 목록의 건수 — 목록이 쓰는 조건 함수를 그대로 부른다. */
@Injectable()
export class PendingCountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalRequestService,
    private readonly notifications: NotificationQueryService,
  ) {}

  async counts(session: Session, query: PendingCountsQuery): Promise<PendingCounts> {
    const when = <T>(operation: string, count: () => Promise<T>): Promise<T> | undefined =>
      hasOperationPermission(session, operation) ? count() : undefined;
    const { inboundFinalizePlantId } = query;
    const [inspections, inbound, approvals, notifications] = await Promise.all([
      when('GET /quality/inspection-requests', () => this.inspections(query.iqcPlantIds)),
      inboundFinalizePlantId === undefined ? undefined
        : when('GET /logistics/inbound-lots', () => this.inbound(inboundFinalizePlantId)),
      when('GET /app/approval-requests', () => this.approvals.pendingCounts(session.userId)),
      // 안 읽은 알림 수는 권한을 보지 않는 조회다 — 자기 알림만 센다.
      this.notifications.unreadCount(session.userId),
    ]);
    return omitEmpty({
      ...inspections,
      ...inbound,
      approvalMyTurn: approvals?.myTurn,
      approvalRequested: approvals?.requested,
      unreadNotifications: notifications.unreadCount,
    });
  }

  private async inbound(plantId: number): Promise<{ inboundFinalize: number; inboundNeedsCheck: number }> {
    const ids = await finalizableIds(this.prisma, { plant_id: plantId });
    return { inboundFinalize: ids.length, inboundNeedsCheck: (await needsCheckIds(this.prisma, ids)).length };
  }

  private async inspections(iqcPlantIds: number[] | undefined): Promise<{ iqc: number; pqc: number; oqc: number }> {
    const count = async (inspectionTypeCode: string, plantIds?: number[]) => this.prisma.inspection_request.count({
      where: await inspectionRequestListWhere(this.prisma, { inspectionTypeCode, plantIds, pendingOnly: true }),
    });
    const [iqc, pqc, oqc] = await Promise.all([count('IQC', iqcPlantIds), count('PQC'), count('OQC')]);
    return { iqc, pqc, oqc };
  }
}
