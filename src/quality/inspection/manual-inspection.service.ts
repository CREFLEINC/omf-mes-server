import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { optional } from '../../common/master';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { writeMeasurementsWithin } from './inspection-measurement-write';
import { restampXrfWithin } from './inspection-xrf';
import { recordInspectionRequestEvent } from './inspection-request-event';
import { assertAccountWorker } from './inspection-result-write-rules';
import { CONFIRMED } from './inspection-rules';
import { resultSummaryWithin } from './iqc-inbound-lot-result';
import {
  InspectionRequestManualCreate,
  assertManualPermission,
  assertManualReferences,
  assertManualShape,
  manualLinkColumns,
} from './manual-inspection-input';
import { MANUAL_TARGET } from './manual-request-detail';

/**
 * 검사 수동 등록(사용자 결정 2026-12-15) — 자동 의뢰가 생기지 않는 공정의 검사 결과를 관리웹이 의뢰+결과 한 번에 남긴다.
 * ⛔ 판정은 기록만 남는다 — 확정 효과(`applyConfirmEffects`: LOT 전이 · 보류 · 부적합 · 인계 · ERP)를 부르지 않는다.
 * ⛔ 연결은 수동 표에만 둔다 — 의뢰의 `lot_id` · `work_order_id` 로 의뢰를 찾는 기존 흐름(실적 등록의 PQC 확인 등)이 수동 건을 못 읽게.
 */
@Injectable()
export class ManualInspectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  /** 만든 의뢰 id — 응답(상세)은 컨트롤러가 커밋 뒤에 다시 읽는다(재전송도 지금 상세). */
  async create(request: Request, context: IdempotencyContext, body: InspectionRequestManualCreate): Promise<{ inspectionRequestId: number }> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    assertManualPermission(body.inspectionTypeCode, session.permissions);
    const replay = await this.idempotency.replayExisting<{ inspectionRequestId: number }>(context);
    if (replay !== undefined) return replay.body;
    await assertManualShape(this.prisma, body);
    await assertManualReferences(this.prisma, body);
    const inspectorId = await assertAccountWorker(this.prisma, session.userId);
    const inspectedAt = new Date(body.inspectedAt);
    // ⛔ 채번은 트랜잭션 «밖»이다(`inspection-result-write.service.ts` 와 같은 이유) · 기간 키는 검사 시각의 UTC 날짜다.
    const period = inspectedAt.toISOString().slice(0, 10);
    const requestNo = await this.numbering.next('INSPECTION_REQUEST', null, period);
    const resultNo = await this.numbering.next('INSPECTION_RESULT', null, period);
    const appUserId = BigInt(session.userId);

    return (await this.idempotency.run(context, async (tx) => {
      const now = new Date();
      const created = await tx.inspection_request.create({
        data: {
          inspection_request_no: requestNo,
          inspection_type_code: body.inspectionTypeCode,
          ...optional('inspection_plan_version_id', body.inspectionPlanVersionId === undefined ? undefined : BigInt(body.inspectionPlanVersionId)),
          target_type_code: MANUAL_TARGET,
          // 짝 id 는 자기 의뢰 id 다 — 번호가 서야 알 수 있어 만든 뒤 채운다.
          target_id: 0n,
          item_id: BigInt(body.itemId),
          target_qty: body.targetQty,
          uom_id: BigInt(body.uomId),
          status_code: 'COMPLETED',
          requested_at: now,
          overall_judgment_code: body.overallJudgmentCode,
          confirmed_at: now,
          confirmed_by: appUserId,
          created_by: appUserId,
        },
        select: { inspection_request_id: true },
      });
      const requestId = created.inspection_request_id;
      await tx.inspection_request.update({ where: { inspection_request_id: requestId }, data: { target_id: requestId } });
      await tx.inspection_request_manual.create({
        data: { inspection_request_id: requestId, ...manualLinkColumns(body), created_by: appUserId, updated_by: appUserId },
      });
      const result = await tx.inspection_result.create({
        data: {
          inspection_result_no: resultNo,
          inspection_request_id: requestId,
          inspection_round: 1,
          inspected_qty: body.inspectedQty,
          accepted_qty: body.acceptedQty,
          rejected_qty: body.rejectedQty,
          held_qty: body.heldQty,
          uom_id: BigInt(body.uomId),
          overall_judgment_code: body.overallJudgmentCode,
          inspector_id: inspectorId,
          inspected_at: inspectedAt,
          confirmed_at: now,
          status_code: CONFIRMED,
          idempotency_key: context.key,
          ...optional('remarks', body.remarks),
          created_by: appUserId,
        },
        select: { inspection_result_id: true },
      });
      await writeMeasurementsWithin(tx, result.inspection_result_id, body.measurements, session.userId);
      // 바로 확정으로 서는 결과다 — XRF 원소가 다 차야 하고 지금 한도로 판정한다. 종합 판정은 막지 않는다(사용자 결정 2026-12-17).
      await restampXrfWithin(tx, result.inspection_result_id);
      await recordInspectionRequestEvent(tx, {
        inspectionRequestId: requestId, eventTypeCode: 'MANUAL_CREATED', inspectionResultId: result.inspection_result_id,
        actor: { appUserId: session.userId }, at: now, summaryAfter: await resultSummaryWithin(tx, result.inspection_result_id),
      });
      return { inspectionRequestId: Number(requestId) };
    })).body;
  }
}
