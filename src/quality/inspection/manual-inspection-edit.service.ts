import { HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { ConflictException, ContractException, ERROR_CODE, field } from '../../common/errors';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { assertUpdated } from '../../common/optimistic-lock';
import { PrismaService } from '../../prisma/prisma.service';
import { writeMeasurementsWithin } from './inspection-measurement-write';
import { restampXrfWithin } from './inspection-xrf';
import { recordInspectionRequestEvent } from './inspection-request-event';
import { assertAccountWorker } from './inspection-result-write-rules';
import { resultSummaryWithin } from './iqc-inbound-lot-result';
import {
  InspectionRequestManualCreate,
  ManualInspectionType,
  assertManualPermission,
  assertManualReferences,
  assertManualShape,
  manualLinkColumns,
} from './manual-inspection-input';
import { MANUAL_TARGET } from './manual-request-detail';

const CANCELLED = 'CANCELLED';
const VERSION_CONFLICT = 'VERSION_CONFLICT';

type Done = { inspectionRequestId: number };

/**
 * 수동 검사 수정 · 취소(사용자 결정 2026-12-15) — 고치기는 통째로 갈아 끼우고, 지우기는 CANCELLED 로 두고 행을 남긴다.
 * ⛔ 등록처럼 확정 효과를 부르지 않는다 — 판정을 바꿔도 LOT · 부적합 · 보류는 그대로다.
 */
@Injectable()
export class ManualInspectionEditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async update(request: Request, context: IdempotencyContext, id: number, version: number, body: InspectionRequestManualCreate): Promise<Done> {
    const replay = await this.idempotency.replayExisting<Done>(context);
    if (replay !== undefined) return replay.body;
    const { session, head } = await this.open(request, BigInt(id));
    if (body.inspectionTypeCode !== head.inspection_type_code) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('inspectionTypeCode', ERROR_CODE.INVALID, '검사 종류는 바꿀 수 없습니다.')]);
    }
    await assertManualShape(this.prisma, body);
    await assertManualReferences(this.prisma, body);
    const inspectorId = await assertAccountWorker(this.prisma, session.userId);
    const appUserId = BigInt(session.userId);

    return (await this.idempotency.run(context, async (tx) => {
      const now = new Date();
      await this.bumpVersion(tx, head.inspection_request_id, version, {
        item_id: BigInt(body.itemId),
        inspection_plan_version_id: body.inspectionPlanVersionId === undefined ? null : BigInt(body.inspectionPlanVersionId),
        target_qty: body.targetQty,
        uom_id: BigInt(body.uomId),
        overall_judgment_code: body.overallJudgmentCode,
        updated_at: now,
        updated_by: appUserId,
      });
      await tx.inspection_request_manual.update({
        where: { inspection_request_id: head.inspection_request_id },
        data: { ...manualLinkColumns(body), updated_at: now, updated_by: appUserId },
      });
      const result = await tx.inspection_result.findFirstOrThrow({
        where: { inspection_request_id: head.inspection_request_id }, orderBy: { inspection_round: 'asc' }, select: { inspection_result_id: true },
      });
      const resultId = result.inspection_result_id;
      const before = await resultSummaryWithin(tx, resultId);
      await tx.inspection_result.update({
        where: { inspection_result_id: resultId },
        data: {
          inspected_qty: body.inspectedQty,
          accepted_qty: body.acceptedQty,
          rejected_qty: body.rejectedQty,
          held_qty: body.heldQty,
          uom_id: BigInt(body.uomId),
          overall_judgment_code: body.overallJudgmentCode,
          inspector_id: inspectorId,
          inspected_at: new Date(body.inspectedAt),
          remarks: body.remarks ?? null,
          updated_at: now,
          updated_by: appUserId,
          version_no: { increment: 1 },
        },
      });
      await tx.inspection_measurement.deleteMany({ where: { inspection_result_id: resultId } });
      await writeMeasurementsWithin(tx, resultId, body.measurements, session.userId);
      await restampXrfWithin(tx, resultId);
      await recordInspectionRequestEvent(tx, {
        inspectionRequestId: head.inspection_request_id, eventTypeCode: 'MANUAL_UPDATED', inspectionResultId: resultId,
        actor: { appUserId: session.userId }, at: now, summaryBefore: before, summaryAfter: await resultSummaryWithin(tx, resultId),
      });
      return { inspectionRequestId: id };
    })).body;
  }

  async cancel(request: Request, context: IdempotencyContext, id: number, version: number, reason: string | undefined): Promise<Done> {
    const replay = await this.idempotency.replayExisting<Done>(context);
    if (replay !== undefined) return replay.body;
    const { session, head } = await this.open(request, BigInt(id));
    const appUserId = BigInt(session.userId);

    return (await this.idempotency.run(context, async (tx) => {
      const now = new Date();
      await this.bumpVersion(tx, head.inspection_request_id, version, { status_code: CANCELLED, updated_at: now, updated_by: appUserId });
      await recordInspectionRequestEvent(tx, {
        inspectionRequestId: head.inspection_request_id, eventTypeCode: 'MANUAL_CANCELLED', actor: { appUserId: session.userId }, at: now,
        summaryBefore: { statusCode: head.status_code }, summaryAfter: { statusCode: CANCELLED }, reason: reason?.trim() || null,
      });
      return { inspectionRequestId: id };
    })).body;
  }

  /** 수동 의뢰이고 취소 전이어야 한다 — 그 다음에 종류별 화면 권한(등록과 같은 규칙). */
  private async open(request: Request, id: bigint) {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    const head = await this.prisma.inspection_request.findUnique({
      where: { inspection_request_id: id }, select: { inspection_request_id: true, inspection_type_code: true, target_type_code: true, status_code: true },
    });
    if (head === null) throw new NotFoundException('없는 검사 의뢰입니다.');
    if (head.target_type_code !== MANUAL_TARGET) {
      throw new ConflictException('user', '수동 등록한 검사만 고치거나 취소할 수 있습니다.', { code: 'INVALID_STATE' });
    }
    if (head.status_code === CANCELLED) throw new ConflictException('user', '취소된 수동 검사입니다.', { code: 'INVALID_STATE' });
    assertManualPermission(head.inspection_type_code as ManualInspectionType, session.permissions);
    return { session, head };
  }

  /** If-Match 대조 — 의뢰 버전을 올리면서 맞춘다. 0건이면 그 사이 누가 고쳤거나 취소했다. */
  private async bumpVersion(
    tx: Prisma.TransactionClient,
    id: bigint,
    version: number,
    data: Prisma.inspection_requestUncheckedUpdateManyInput,
  ): Promise<void> {
    const updated = await tx.inspection_request.updateMany({
      where: { inspection_request_id: id, version_no: version, status_code: { not: CANCELLED } },
      data: { ...data, version_no: { increment: 1 } },
    });
    if (updated.count === 0) {
      const current = await tx.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: id }, select: { version_no: true } });
      assertUpdated(0, 'user', { code: VERSION_CONFLICT, currentVersion: String(current.version_no) });
    }
  }
}
