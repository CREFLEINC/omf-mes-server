/** 불량을 빼고 채운 뒤 다시 뽑을 라벨(POP P-04-11 · 사용자 결정 2026-12-25) — 대상 · 라벨 수량 · 단말 권한. */
import { randomUUID } from 'node:crypto';

import { acceptLotOqc } from './support/accepted-lot-oqc';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 빼기 · 채우기 라벨 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const validate = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LBL-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LBL-${suffix}`, defect_name: `라벨 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);
  afterAll(() => x.close());

  /** 25개를 만든 LOT — 실적 배분이 라벨 수량의 바탕이다. */
  async function make(accepted: boolean) {
    const lot = await x.f.lot({ balances: [{ warehouse: 'wh1', qty: 25 }] });
    await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', lifecycle_status_code: 'ACTIVE' } });
    const key = `${x.f.run}-LB-${lot.lotId}`;
    await x.prisma.production_result.create({ data: {
      production_result_no: key, work_order_id: x.f.ids.workOrder, result_sequence: lot.lotId, good_qty: 25, uom_id: x.f.ids.uom, result_source_code: 'MANUAL',
      occurred_at: new Date('2026-12-20T01:00:00.000Z'), worker_id: x.f.pop.workerId, status_code: 'CONFIRMED', idempotency_key: key,
      production_result_lot_allocation: { create: { lot_id: BigInt(lot.lotId), allocated_qty: 25, uom_id: x.f.ids.uom } },
    } });
    if (accepted) await acceptLotOqc(x.prisma, lot.lotId);
    return lot;
  }
  const judge = (lotId: number, removedQty: number, refills: { sourceLotId: number; qty: number }[]) =>
    x.f.asTerminal(x.f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), x.f.pop).send({
      lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-25T03:00:00.000Z', businessDate: '2026-12-24', removedQty, refills, defects: [{ defectCodeId, defectQty: 5 }],
    });
  const labelsOf = (body: { labels: { lotId: number; qty: number; producedAt: string | null }[] }) =>
    body.labels.map((label) => [label.lotId, label.qty, label.producedAt]);
  const AT = '2026-12-20T01:00:00.000Z';

  it('전부 채우면 불량 LOT 과 준 LOT 의 라벨만, 덜 채우면 판정한 LOT 의 라벨도 다시 뽑는다 — 수량은 준 만큼 줄고 받은 만큼 는다', async () => {
    const [full, short, donor] = [await make(false), await make(false), await make(true)];
    const first = (await judge(full.lotId, 2, [{ sourceLotId: donor.lotId, qty: 2 }]).expect(201)).body;
    expect(validate(first)).toBe(true);
    expect(labelsOf(first)).toEqual([[first.defectLot.lotId, 2, AT], [donor.lotId, 23, AT]]);
    const second = (await judge(short.lotId, 5, [{ sourceLotId: donor.lotId, qty: 1 }]).expect(201)).body;
    expect(labelsOf(second)).toEqual([[second.defectLot.lotId, 5, AT], [donor.lotId, 22, AT], [short.lotId, 21, AT]]);
    expect(second.labels.map((label: { issueSeq: number }) => label.issueSeq)).toEqual([1, 2, 1]);

    const issue = await x.prisma.document_issue_log.findUniqueOrThrow({ where: { document_issue_log_id: BigInt(second.labels[1].documentIssueLogId) } });
    expect(issue).toMatchObject({ document_type_code: 'PRODUCTION_LOT_LABEL', lot_id: BigInt(donor.lotId), reissue_reason_code: 'LOT_SPLIT', print_outcome_code: 'PENDING', terminal_id: x.f.pop.terminalId });
  });

  it('빼지 않은 판정은 라벨을 다시 뽑지 않는다', async () => {
    const lot = await make(false);
    expect((await judge(lot.lotId, 0, []).expect(201)).body.labels).toEqual([]);
  });

  it('라벨을 뽑을 수 없는 단말은 빼지도, 가져올 LOT 을 찾지도 못한다', async () => {
    const [lot, donor] = [await make(false), await make(true)];
    await x.prisma.terminal_process.updateMany({ where: { terminal_id: x.f.pop.terminalId }, data: { can_print_label: false } });
    try {
      const found = await x.f.asTerminal(x.f.http().get('/api/quality/lot-oqc-inspections:refill-candidates').query({ lotId: lot.lotId }), x.f.pop).expect(409);
      const judged = await judge(lot.lotId, 2, [{ sourceLotId: donor.lotId, qty: 2 }]).expect(409);
      expect([found.body.code, judged.body.code]).toEqual(['LABEL_NOT_ALLOWED', 'LABEL_NOT_ALLOWED']);
      await judge(lot.lotId, 0, []).expect(201);
    } finally {
      await x.prisma.terminal_process.updateMany({ where: { terminal_id: x.f.pop.terminalId }, data: { can_print_label: true } });
    }
  });
});
