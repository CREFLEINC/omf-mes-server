import type { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { DefectRecordWriteService, InspectionDefectInput, PreparedInspectionDefects } from '../defect/defect-record-write.service';
import { removeResultDefectsWithin } from './inspection-rejection-defects';

const OQC = 'OQC';
const REJECTED = 'REJECTED';

/**
 * 출하 OQC 결과 본문의 불합격 사유(사용자 결정 2026-12-09) — 트랜잭션 «밖» 검증.
 * `undefined` = 싣지 않음(기록에 손대지 않는다) · `null` = 빈 배열(지운다).
 * ⭐ 불합격 판정일 때만 받는다. 수량은 발견한 불량 개수다 — 합계를 불합격·검사 수량과 맞추지 않는다
 *    (출하 OQC 는 판정만 받고 수량은 매칭 LOT 합이라 맞출 값이 없고, 한 개에 불량이 둘일 수 있다).
 */
export async function prepareOqcDefects(
  defects: DefectRecordWriteService,
  rows: InspectionDefectInput[] | undefined,
  judgment: string | null,
  uomId: number,
  inspectionRequestId: bigint,
): Promise<PreparedInspectionDefects | null | undefined> {
  if (rows === undefined) return undefined;
  if (rows.length === 0) return null;
  if (judgment !== REJECTED) {
    throw one(field('defects', ERROR_CODE.INVALID, '불량 내역은 불합격 판정일 때만 보낼 수 있습니다.'));
  }
  return defects.prepareInspectionDefects(rows, uomId, inspectionRequestId, OQC);
}

/**
 * 결과 저장과 같은 트랜잭션에서 그 결과의 OQC 불량 기록을 맞춘다.
 * - 본문에 사유가 왔으면(빈 배열 포함) 통째로 바꾼다.
 * - 판정이 불합격이 아니면 남아 있던 기록을 지운다 — IQC 는 확정이 지우는데, 출하 OQC 는 검사자가 확정하지 않고 출하 완료가 확정한다.
 * - 그대로 두는 기록도 LOT 은 다시 맞춘다 — 같은 저장이 매칭을 바꿨을 수 있다. 매칭이 하나일 때만 그 LOT 이다(IQC 와 같다).
 */
export async function syncOqcDefectsWithin(
  tx: Prisma.TransactionClient,
  defects: DefectRecordWriteService,
  input: {
    inspectionResultId: bigint;
    judgment: string | null;
    prepared: PreparedInspectionDefects | null | undefined;
    lotIds: readonly bigint[];
    detectedAt: Date;
    actor: { appUserId?: number; workerId?: bigint | null };
  },
): Promise<void> {
  const lotId = input.lotIds.length === 1 ? input.lotIds[0] : null;
  if (input.prepared === undefined && input.judgment === REJECTED) {
    await tx.defect_record.updateMany({
      where: { inspection_result_id: input.inspectionResultId, source_type_code: OQC },
      data: { lot_id: lotId },
    });
    return;
  }
  await removeResultDefectsWithin(tx, input.inspectionResultId, OQC);
  if (input.prepared == null) return;
  await defects.writeInspectionDefectsWithin(
    tx,
    input.prepared,
    { inspectionResultId: input.inspectionResultId, lotId, workOrderId: null, detectedAt: input.detectedAt },
    input.actor,
  );
}
