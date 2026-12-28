import type { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { LotHoldService, LotQualityStatusService, PutawayPendingNotifier } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { DefectRecordWriteService } from '../defect/defect-record-write.service';
import { InspectionConfirmService } from './inspection-confirm.service';
import { IqcRejectedHandoverNotifier } from './iqc-rejected-handover';

/** omf-all-around#105 — PQC 합격 확정이 그 W/O 의 생산된 검사대기 생산LOT 을 정상으로 올린다. */
function harness(
  judgment: string,
  options: { acceptanceNumber?: number | null; rejectedQty?: number; heldLotIds?: bigint[]; acceptedBefore?: boolean } = {},
) {
  const findMany = jest.fn().mockResolvedValue([{ lot_id: 41n }, { lot_id: 42n }]);
  const openHolds = jest.fn().mockResolvedValue((options.heldLotIds ?? []).map((lot_id) => ({ lot_id })));
  const tx = {
    inspection_request: {
      // 입하 LOT 요청이 아니다 — 종합 판정 칸을 채우지 않는다(피처 005).
      findUniqueOrThrow: jest.fn().mockResolvedValue({ inspection_type_code: 'IQC', inbound_lot_id: null }),
      update: jest.fn().mockResolvedValue({
        lot_id: null,
        work_order_id: 7n,
        inspection_type_code: 'PQC',
        inspection_plan_version: { acceptance_number: options.acceptanceNumber ?? null },
      }),
    },
    inspection_result: { count: jest.fn().mockResolvedValue(options.acceptedBefore === true ? 1 : 0) },
    lot: { findMany },
    // 제품 분리 자손 넓히기(피처 013 R-15) — 이 시험의 LOT 에는 자식이 없다.
    $queryRaw: jest.fn().mockResolvedValue([{ lot_id: 41n }, { lot_id: 42n }]),
    lot_hold: { findMany: openHolds },
  } as unknown as Prisma.TransactionClient;
  const lots = { moveWithin: jest.fn().mockResolvedValue({ movedLotIds: [] }) } as unknown as LotQualityStatusService;
  const holds = { lockLotsWithin: jest.fn().mockResolvedValue([]) } as unknown as LotHoldService;
  const service = new InspectionConfirmService({} as PrismaService, {} as DocumentStateService, lots, holds, {} as NumberingService, {} as DefectRecordWriteService, { rejected: jest.fn() } as unknown as IqcRejectedHandoverNotifier,
    { lot: jest.fn() } as unknown as PutawayPendingNotifier);
  const run = () =>
    service.applyConfirmEffects(tx, {
      inspectionResultId: 8n,
      inspectionRequestId: 9n,
      judgment,
      rejectedQty: options.rejectedQty ?? 0,
      changedAt: new Date('2026-10-16T01:00:00Z'),
      appUserId: 5,
    });
  return { run, findMany, lots };
}

describe('PQC 확정 — 생산LOT 정상 전환 (omf-all-around#105)', () => {
  it('합격이면 실적이 난(대기·폐번 아님) 검사대기 생산LOT 을 C4 로 옮긴다', async () => {
    const { run, findMany, lots } = harness('ACCEPTED');
    await run();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          source_id: 7n,
          // 폐번(VOIDED) — 취소된 W/O 의 LOT 은 남은 PQC 를 확정해도 옮기지 않는다(#213).
          lifecycle_status_code: { notIn: ['WAITING', 'VOIDED'] },
        }),
      }),
    );
    // 검사 대기 여부는 뿌리 + 제품 분리 자식 각자로 본다(피처 013 R-15).
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { lot_id: { in: [41n, 42n] }, status_code: 'INSPECTION_PENDING' } }),
    );
    expect(lots.moveWithin).toHaveBeenCalledWith(
      expect.anything(),
      [41n, 42n],
      'inspection-accepted',
      expect.objectContaining({ changedBy: 5n, sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: 8n }),
    );
  });

  it('허용 수를 넘었어도 합격으로 확정하면 정상으로 올린다 — C14 를 타지 않는다 (#533)', async () => {
    const { run, lots } = harness('ACCEPTED', { acceptanceNumber: 1, rejectedQty: 2 });
    await run();

    expect(lots.moveWithin).toHaveBeenCalledTimes(1);
    expect(lots.moveWithin).toHaveBeenCalledWith(expect.anything(), [41n, 42n], 'inspection-accepted', expect.anything());
  });

  it.each(['HELD', 'REJECTED'])('허용 수를 넘은 %s 는 생산LOT 을 검사 대기로 돌린다', async (judgment) => {
    const { run, lots } = harness(judgment, { acceptanceNumber: 1, rejectedQty: 2 });
    await run();

    expect(lots.moveWithin).toHaveBeenCalledTimes(1);
    expect(lots.moveWithin).toHaveBeenCalledWith(expect.anything(), [41n, 42n], 'pqc-acceptance-exceeded', expect.anything());
  });

  it('앞 회차가 합격이면 재검사 불합격이 허용 수 이내여도 검사 대기로 되돌린다 (#533)', async () => {
    const { run, lots } = harness('REJECTED', { acceptanceNumber: 2, rejectedQty: 1, acceptedBefore: true });
    await run();

    expect(lots.moveWithin).toHaveBeenCalledWith(expect.anything(), [41n, 42n], 'pqc-acceptance-exceeded', expect.anything());
  });

  it('합격판정개수 이내면 C14 없이 정상으로 올린다', async () => {
    const { run, lots } = harness('ACCEPTED', { acceptanceNumber: 2, rejectedQty: 2 });
    await run();

    expect(lots.moveWithin).toHaveBeenCalledWith(expect.anything(), [41n, 42n], 'inspection-accepted', expect.anything());
  });

  /* #105 리뷰 — IQC 확정·생략 실행처럼 다른 열린 보류가 있는 LOT 은 올리지 않는다. */
  it('⛔ 다른 열린 보류가 있는 생산LOT 은 정상으로 올리지 않는다', async () => {
    const { run, lots } = harness('ACCEPTED', { heldLotIds: [42n] });
    await run();

    expect(lots.moveWithin).toHaveBeenCalledWith(expect.anything(), [41n], 'inspection-accepted', expect.anything());
  });

  it.each(['HELD', 'REJECTED'])('%s 이면 생산LOT 을 옮기지 않는다', async (judgment) => {
    const { run, findMany } = harness(judgment);
    await run();

    expect(findMany).not.toHaveBeenCalled();
  });
});
