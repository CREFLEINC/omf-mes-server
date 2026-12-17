import type { Prisma } from '@prisma/client';

import { productionRootOf } from '../../core/lot';
import type { NumberingService } from '../../core/numbering';
import type { PrismaService } from '../../prisma/prisma.service';
import { DefectRecordWriteService, InspectionDefectInput, PreparedInspectionDefects } from '../defect/defect-record-write.service';
import { createIqcNonconformanceWithin } from './iqc-nonconformance';
import { OQC } from './oqc-lot-result';
import { prepareOqcDefects } from './oqc-result-defects';

/** 불합격 저장이 트랜잭션 «밖»에서 미리 받는 것 — 부적합 번호와 검증한 불량 사유. */
export interface LotOqcRejection {
  nonconformanceNo: string;
  defects: PreparedInspectionDefects | null;
}

/** 불합격이 아니면 null(불합격이 아닌데 불량 사유가 왔으면 400). */
export async function prepareLotOqcRejection(
  deps: { prisma: PrismaService; numbering: NumberingService; defects: DefectRecordWriteService },
  body: { lotId: number; overallJudgmentCode: string; defects?: InspectionDefectInput[] },
  plantId: bigint,
  period: string,
): Promise<LotOqcRejection | null> {
  const lot = await deps.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(body.lotId) }, select: { uom_id: true } });
  const defects = await prepareOqcDefects(deps.defects, body.defects, body.overallJudgmentCode, Number(lot.uom_id), { plantId });
  if (body.overallJudgmentCode !== 'REJECTED') return null;
  return { nonconformanceNo: await deps.numbering.next('NONCONFORMANCE', null, period), defects: defects ?? null };
}

/**
 * 불합격 확정과 같은 트랜잭션에서 불량 기록과 처분 대기 부적합을 세운다. LOT 은 확정 효과가 이미 불량으로 옮겼다.
 * ⭐ 부적합에 LOT 을 만든 W/O 를 잇는다 — 없으면 재작업 W/O 를 발행할 수 없다. 나눈 LOT 은 원래 LOT 의 W/O 다.
 */
export async function rejectLotOqcWithin(
  tx: Prisma.TransactionClient,
  defects: DefectRecordWriteService,
  rejection: LotOqcRejection,
  at: {
    requestId: bigint; resultId: bigint; lot: { lot_id: bigint; item_id: bigint; uom_id: bigint };
    qty: Prisma.Decimal; inspectedAt: Date; workerId: bigint; at: Date;
  },
): Promise<string | null> {
  const lotId = at.lot.lot_id;
  if (rejection.defects !== null) {
    // 불량 기록에는 W/O 를 잇지 않는다 — 이으면 최종 마감된 W/O 의 LOT 을 불합격시킬 수 없다(출하 OQC 와 같다).
    await defects.writeInspectionDefectsWithin(
      tx, rejection.defects,
      { inspectionResultId: at.resultId, lotId, workOrderId: null, detectedAt: at.inspectedAt }, { workerId: at.workerId },
    );
  }
  const root = (await productionRootOf(tx, [lotId])).get(lotId);
  const created = await createIqcNonconformanceWithin(tx, {
    nonconformanceNo: rejection.nonconformanceNo, inspectionResultId: at.resultId, inspectionRequestId: at.requestId,
    request: { inspection_type_code: OQC, ...at.lot, work_order_id: root?.workOrderId ?? null },
    qty: at.qty.toNumber(), appUserId: undefined, at: at.at, title: '출하검사 불합격 — 생산 창고 OQC',
  });
  return created === null ? null : rejection.nonconformanceNo;
}
