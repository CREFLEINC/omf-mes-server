import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { findInspectionPlanVersion } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { recordInspectionRequestEvent } from './inspection-request-event';
import { isBundleIqcTarget } from './inspection-request-lots';

type Db = Prisma.TransactionClient;
export interface InspectionPlanUpdateView {
  versionNo: number;
  currentVersionId: number | null;
  currentPlanVersion: number | null;
  latestVersionId: number | null;
  latestPlanVersion: number | null;
  available: boolean;
  blockedReason: string | null;
}

@Injectable()
export class InspectionRequestPlanService {
  constructor(private readonly prisma: PrismaService) {}

  async check(id: number): Promise<InspectionPlanUpdateView> {
    return this.inspect(this.prisma as unknown as Db, BigInt(id));
  }

  async apply(tx: Db, id: number, body: { versionNo: number; inspectionPlanVersionId: number }, userId: number) {
    await tx.$queryRaw`SELECT inspection_request_id FROM quality.inspection_request WHERE inspection_request_id = ${BigInt(id)} FOR UPDATE`;
    const view = await this.inspect(tx, BigInt(id));
    if (view.versionNo !== body.versionNo) throw new ConflictException('user', '검사 의뢰가 변경되었습니다. 다시 조회하세요.', { code: 'VERSION_CONFLICT', currentVersion: String(view.versionNo) });
    if (!view.available || view.latestVersionId !== body.inspectionPlanVersionId) throw new ConflictException('user', view.blockedReason ?? '최신 검사 기준이 변경되었습니다. 다시 확인하세요.', { code: 'INVALID_STATE' });
    await tx.inspection_request.update({ where: { inspection_request_id: BigInt(id) }, data: {
      inspection_plan_version_id: BigInt(body.inspectionPlanVersionId), version_no: { increment: 1 }, updated_by: BigInt(userId), updated_at: new Date(),
    } });
    await recordInspectionRequestEvent(tx, { inspectionRequestId: BigInt(id), eventTypeCode: 'PLAN_VERSION_UPDATED', actor: { appUserId: userId }, at: new Date(),
      summaryBefore: { inspectionPlanVersionId: view.currentVersionId, planVersion: view.currentPlanVersion },
      summaryAfter: { inspectionPlanVersionId: view.latestVersionId, planVersion: view.latestPlanVersion },
    });
    return { ...view, versionNo: view.versionNo + 1, currentVersionId: view.latestVersionId, currentPlanVersion: view.latestPlanVersion, available: false };
  }

  private async inspect(db: Db, id: bigint): Promise<InspectionPlanUpdateView> {
    const request = await db.inspection_request.findUnique({ where: { inspection_request_id: id }, include: {
      inspection_plan_version: { select: { plan_version: true } },
      inbound_lot: { select: { plant: { select: { timezone_code: true } } } },
      // 도착 검사는 받는 공장의 오늘이다.
      stock_transfer: { select: { warehouse_stock_transfer_to_warehouse_idTowarehouse: { select: { plant: { select: { timezone_code: true } } } } } },
    } });
    if (request === null) throw new NotFoundException('없는 검사 의뢰입니다.');
    const view: InspectionPlanUpdateView = { versionNo: request.version_no,
      currentVersionId: request.inspection_plan_version_id === null ? null : Number(request.inspection_plan_version_id),
      currentPlanVersion: request.inspection_plan_version?.plan_version ?? null,
      latestVersionId: null, latestPlanVersion: null, available: false, blockedReason: null };
    if (request.inspection_type_code !== 'IQC' || !isBundleIqcTarget(request.target_type_code) || !['REQUESTED', 'IN_PROGRESS'].includes(request.status_code)) return { ...view, blockedReason: '입하 자재의 검사 대기 건만 기준을 변경할 수 있습니다.' };
    const latestId = await findInspectionPlanVersion(db, 'IQC', Number(request.item_id), localDate(new Date(), (request.inbound_lot ?? request.stock_transfer?.warehouse_stock_transfer_to_warehouse_idTowarehouse)?.plant.timezone_code ?? 'Asia/Ho_Chi_Minh'));
    if (latestId === null) return { ...view, blockedReason: '오늘 유효한 확정 검사 기준이 하나로 정해져 있지 않습니다.' };
    const latest = await db.inspection_plan_version.findUniqueOrThrow({ where: { inspection_plan_version_id: latestId }, select: { plan_version: true } });
    view.latestVersionId = Number(latestId); view.latestPlanVersion = latest.plan_version;
    if (view.currentVersionId === view.latestVersionId) return view;
    if (await db.inspection_result.count({ where: { inspection_request_id: id } }) > 0) return { ...view, blockedReason: '저장된 검사 결과가 있어 기준을 변경할 수 없습니다.' };
    return { ...view, available: true };
  }
}
