/** 생산 창고 OQC 판정 취소(POP P-04-11 · 사용자 결정 2026-12-25) — 실수로 저장한 마지막 판정을 결재 없이 판정 전으로 되돌린다. */
import { randomUUID } from 'node:crypto';

import { cancelUnjudgedLotOqcRequests } from '../src/core/quality/lot-oqc-auto-request';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 판정 취소 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const cancelled = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel');

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LOC-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LOC-${suffix}`, defect_name: `판정취소 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);

  afterAll(() => x.close());

  const cancel = (resultId: number, key: string = randomUUID()) =>
    x.f.asTerminal(x.f.http().post(`/api/quality/lot-oqc-inspections/${resultId}:cancel`).set('Idempotency-Key', key), x.f.pop);
  const requestOf = (id: number) => x.prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(id) } });

  it('합격을 취소하면 판정하지 않은 LOT 으로 돌아가 바로 다시 판정한다 · 취소한 사람과 시각이 남는다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'ACCEPTED');
    expect((await x.look(lot.lotNo)).lastJudgment).toMatchObject({ inspectionResultId: made.inspectionResultId, cancelBlockedCode: null });

    const { body } = await cancel(made.inspectionResultId).expect(200);

    expect(cancelled(body)).toBe(true);
    expect(body).toMatchObject({ lotId: lot.lotId, lotNo: lot.lotNo, lotStatusCode: 'NORMAL', cancelledNonconformanceNo: null });
    expect((await requestOf(made.inspectionRequestId)).status_code).toBe('CANCELLED');
    expect(await x.look(lot.lotNo)).toMatchObject({ lastJudgment: null, blockedCode: null });
    const event = await x.prisma.inspection_request_event.findFirstOrThrow({
      where: { inspection_result_id: BigInt(made.inspectionResultId), event_type_code: 'CONFIRM_CANCELLED' },
    });
    expect(event).toMatchObject({ actor_worker_id: x.f.pop.workerId, occurred_at: new Date(body.cancelledAt), summary_before: expect.objectContaining({ overallJudgmentCode: 'ACCEPTED' }) });
    expect((await x.judge(lot.lotId, 'REJECTED', { reinspectionReasonCode: undefined })).round).toBe(1);
  });

  it('불합격을 취소하면 LOT 은 정상으로, 부적합은 취소로, 불량 기록은 없던 것으로 돌아간다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'REJECTED', { defects: [{ defectCodeId, defectQty: 3 }] });

    const { body } = await cancel(made.inspectionResultId).expect(200);

    expect(body).toMatchObject({ lotStatusCode: 'NORMAL', cancelledNonconformanceNo: made.nonconformanceNo });
    expect((await x.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } })).status_code).toBe('NORMAL');
    expect(await x.nonconformancesOf(lot.lotId)).toEqual([expect.objectContaining({ status_code: 'CANCELLED', closed_at: expect.any(Date) })]);
    expect(await x.prisma.defect_record.count({ where: { inspection_result_id: BigInt(made.inspectionResultId) } })).toBe(0);
    await x.move(lot.lotId, 'wh1', 'wh2');
  });

  it('마지막 판정부터 차례로 취소한다 — 보류 뒤 합격을 취소하면 보류로, 보류까지 취소하면 판정 전으로', async () => {
    const lot = await x.makeLot();
    const held = await x.judge(lot.lotId, 'HELD');
    const accepted = await x.judge(lot.lotId, 'ACCEPTED');
    expect((await cancel(held.inspectionResultId).expect(409)).body.code).toBe('NOT_LAST_JUDGMENT');

    expect((await cancel(accepted.inspectionResultId).expect(200)).body.lotStatusCode).toBe('INSPECTION_PENDING');
    expect((await x.look(lot.lotNo)).lastJudgment).toMatchObject({ judgmentCode: 'HELD', cancelBlockedCode: null });
    expect((await requestOf(held.inspectionRequestId)).status_code).toBe('COMPLETED');

    const again = await x.judge(lot.lotId, 'ACCEPTED');
    expect(again.round).toBe(3);
    expect((await x.prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(again.inspectionResultId) } })).previous_result_id)
      .toBe(BigInt(held.inspectionResultId));
    await cancel(again.inspectionResultId).expect(200);
    expect((await cancel(held.inspectionResultId).expect(200)).body.lotStatusCode).toBe('NORMAL');
    expect(await x.look(lot.lotNo)).toMatchObject({ lastJudgment: null, blockedCode: null });
  });

  it('LOT 완료 때 자동으로 선 의뢰는 검사 대기로 돌아가고, LOT 완료가 풀리면 거둔다', async () => {
    const lot = await x.makeLot();
    const auto = await x.prisma.inspection_request.create({ data: {
      inspection_request_no: `${x.f.run}-AUTO`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: BigInt(lot.lotId), lot_id: BigInt(lot.lotId),
      item_id: x.f.ids.itemA, uom_id: x.f.ids.uom, target_qty: 25, status_code: 'REQUESTED', requested_at: new Date('2026-12-25T01:00:00.000Z'),
    } });
    const made = await x.judge(lot.lotId, 'ACCEPTED');
    expect(made.inspectionRequestId).toBe(Number(auto.inspection_request_id));

    await cancel(made.inspectionResultId).expect(200);

    expect((await requestOf(made.inspectionRequestId)).status_code).toBe('REQUESTED');
    await x.prisma.$transaction((tx) => cancelUnjudgedLotOqcRequests(tx, [BigInt(lot.lotId)], undefined));
    expect((await requestOf(made.inspectionRequestId)).status_code).toBe('CANCELLED');
  });

  it('재작업 창고의 재검을 취소하면 불량으로 돌아가고 이전 부적합이 처분 대기로 다시 열려, 다시 재검할 수 있다', async () => {
    const lot = await x.makeLot();
    await x.judge(lot.lotId, 'REJECTED');
    await x.prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: x.f.ids.rework, location_id: x.f.ids.locRework } });
    const retest = await x.judge(lot.lotId, 'ACCEPTED');
    expect((await x.nonconformancesOf(lot.lotId))[0].status_code).toBe('DECIDED');

    expect((await cancel(retest.inspectionResultId).expect(200)).body.lotStatusCode).toBe('DEFECTIVE');

    expect(await x.nonconformancesOf(lot.lotId)).toEqual([
      expect.objectContaining({ status_code: 'PENDING_DECISION', closed_at: null, action_description: null, action_completed_at: null }),
    ]);
    expect(await x.look(lot.lotNo)).toMatchObject({ blockedCode: null, lastJudgment: { judgmentCode: 'REJECTED' } });
    const again = await x.judge(lot.lotId, 'ACCEPTED');
    await x.move(lot.lotId, 'rework', 'wh2');
    expect((await cancel(again.inspectionResultId).expect(409)).body.code).toBe('STOCK_MOVED');
  });

  it('관리웹 계정의 취소와 다른 공장 판정의 취소는 받지 않는다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'ACCEPTED');
    await x.f.asSession(x.f.http().post(`/api/quality/lot-oqc-inspections/${made.inspectionResultId}:cancel`).set('Idempotency-Key', randomUUID()).set('X-Worker-No', x.f.pop.workerNo)).expect(403);

    await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { plant_id: x.f.ids.plant2 } });
    await cancel(made.inspectionResultId).expect(401);
  });

  it('같은 요청을 다시 보내면 같은 답을 주고, 새로 취소하면 이미 취소됨이다', async () => {
    const lot = await x.makeLot();
    const made = await x.judge(lot.lotId, 'HELD');
    const key = randomUUID();
    const first = await cancel(made.inspectionResultId, key).expect(200);

    expect((await cancel(made.inspectionResultId, key).expect(200)).body).toEqual(first.body);
    expect((await cancel(made.inspectionResultId).expect(409)).body.code).toBe('ALREADY_CANCELLED');
  });

  it('취소한 판정은 검사 실적과 이력에서 빠지고, 상태로 찾으면 나온다 · 고칠 수 없다', async () => {
    const lot = await x.makeLot();
    await x.judge(lot.lotId, 'HELD');
    const made = await x.judge(lot.lotId, 'ACCEPTED');
    await cancel(made.inspectionResultId).expect(200);
    const results = async (query: object) => (await x.f.asSession(x.f.http().get('/api/quality/inspection-results').query({ lotId: lot.lotId, ...query })).expect(200))
      .body.items.map((row: { overallJudgmentCode: string }) => row.overallJudgmentCode);

    expect(await results({})).toEqual(['HELD']);
    expect(await results({ finalRoundOnly: true })).toEqual(['HELD']);
    expect(await results({ statusCode: 'CANCELLED', finalRoundOnly: true })).toEqual(['ACCEPTED']);

    const only = await x.makeLot();
    await x.prisma.inspection_request.create({ data: {
      inspection_request_no: `${x.f.run}-HIST`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: BigInt(only.lotId), lot_id: BigInt(only.lotId),
      item_id: x.f.ids.itemA, uom_id: x.f.ids.uom, target_qty: 25, status_code: 'REQUESTED', requested_at: new Date('2026-12-25T01:00:00.000Z'),
    } });
    const single = await x.judge(only.lotId, 'ACCEPTED');
    const history = async () => (await x.f.asTerminal(x.f.http().get('/api/quality/inspection-requests')
      .query({ inspectionTypeCode: 'OQC', inspectionHistory: true, inspectedFrom: '2026-12-25T00:00:00Z', inspectedTo: '2026-12-26T00:00:00Z', q: only.lotNo }), x.f.pop).expect(200))
      .body.items.map((item: { lastJudgmentCode?: string | null }) => item.lastJudgmentCode);
    expect(await history()).toEqual(['ACCEPTED']);
    // 줄의 마지막 판정 — 회차가 가장 큰 결과이고, 취소하면 앞 회차로 돌아간다.
    const again = await x.prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(single.inspectionResultId) } });
    const { inspection_result_id: _id, ...copy } = again;
    const second = await x.prisma.inspection_result.create({ data: { ...copy, inspection_result_no: `${x.f.run}-HIST2`, idempotency_key: randomUUID(), inspection_round: again.inspection_round + 1, overall_judgment_code: 'HELD' } as never });
    expect(await history()).toEqual(['HELD']);
    await x.prisma.inspection_result.update({ where: { inspection_result_id: second.inspection_result_id }, data: { status_code: 'CANCELLED' } });
    expect(await history()).toEqual(['ACCEPTED']);
    await x.prisma.inspection_result.delete({ where: { inspection_result_id: second.inspection_result_id } });
    await cancel(single.inspectionResultId).expect(200);
    expect(await history()).toEqual([]);

    const row = await x.prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(single.inspectionResultId) } });
    const { body } = await x.f.asSession(x.f.http().put(`/api/quality/inspection-results/${single.inspectionResultId}`).set('If-Match', String(row.version_no)).set('Idempotency-Key', randomUUID()))
      .send({ remarks: '고침' }).expect(409);
    expect(body.code).toBe('INVALID_STATE');
  });
});
