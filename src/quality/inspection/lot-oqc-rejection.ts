import { Prisma } from '@prisma/client';

import { productionRootOf } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { DefectRecordWriteService, InspectionDefectInput, PreparedInspectionDefects } from '../defect/defect-record-write.service';
import { createIqcNonconformanceWithin } from './iqc-nonconformance';
import { OQC } from './oqc-lot-result';

/** 저장이 트랜잭션 «밖»에서 미리 받는 것 — 검증한 불량 내역과, 불합격이나 불량 빼기가 쓸 부적합 번호. */
export interface LotOqcFindings {
  defects: PreparedInspectionDefects | null;
  nonconformanceNo: string | null;
}

/** 불량 내역은 모든 판정에서 받는다(사용자 결정 2026-12-25) — 합격한 LOT 에서도 불량을 발견한다. */
export async function prepareLotOqcFindings(
  deps: { prisma: PrismaService; numbering: NumberingService; defects: DefectRecordWriteService },
  body: { lotId: number; defects?: InspectionDefectInput[] },
  at: { plantId: bigint; period: string; needsNonconformance: boolean },
): Promise<LotOqcFindings> {
  const rows = body.defects ?? [];
  const lot = await deps.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(body.lotId) }, select: { uom_id: true } });
  const defects = rows.length === 0 ? null : await deps.defects.prepareInspectionDefects(rows, Number(lot.uom_id), { plantId: at.plantId }, OQC);
  return { defects, nonconformanceNo: at.needsNonconformance ? await deps.numbering.next('NONCONFORMANCE', null, at.period) : null };
}

/** 불량 기록에는 W/O 를 잇지 않는다 — 이으면 최종 마감된 W/O 의 LOT 을 판정할 수 없다(출하 OQC 와 같다). */
export async function writeLotOqcDefectsWithin(
  tx: Prisma.TransactionClient,
  defects: DefectRecordWriteService,
  prepared: PreparedInspectionDefects | null,
  at: { resultId: bigint; lotId: bigint; inspectedAt: Date; workerId: bigint },
): Promise<void> {
  if (prepared === null) return;
  await defects.writeInspectionDefectsWithin(
    tx, prepared, { inspectionResultId: at.resultId, lotId: at.lotId, workOrderId: null, detectedAt: at.inspectedAt }, { workerId: at.workerId },
  );
}

/**
 * 판정과 같은 트랜잭션에서 처분 대기 부적합을 세운다 — 불합격한 LOT, 또는 합격 판정에서 뺀 불량 LOT.
 * ⭐ 부적합에 LOT 을 만든 W/O 를 잇는다 — 없으면 재작업 W/O 를 발행할 수 없다. 나눈 LOT 은 원래 LOT 의 W/O 다.
 */
export async function openLotOqcNonconformanceWithin(
  tx: Prisma.TransactionClient,
  input: {
    nonconformanceNo: string; title: string; requestId: bigint; resultId: bigint;
    lot: { lot_id: bigint; item_id: bigint; uom_id: bigint }; qty: Prisma.Decimal; at: Date;
  },
): Promise<bigint | null> {
  const root = (await productionRootOf(tx, [input.lot.lot_id])).get(input.lot.lot_id);
  return createIqcNonconformanceWithin(tx, {
    nonconformanceNo: input.nonconformanceNo, inspectionResultId: input.resultId, inspectionRequestId: input.requestId,
    request: { inspection_type_code: OQC, lot_id: input.lot.lot_id, item_id: input.lot.item_id, uom_id: input.lot.uom_id, work_order_id: root?.workOrderId ?? null },
    qty: input.qty.toNumber(), appUserId: undefined, at: input.at, title: input.title,
  });
}
