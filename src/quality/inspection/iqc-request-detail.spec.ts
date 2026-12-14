import { lotJudgmentViews } from './iqc-request-detail';

type Row = Parameters<typeof lotJudgmentViews>[1][number];

const result = (id: number, round: number, judgment: string | null, lotIds: number[]): Row =>
  ({
    inspection_result_id: BigInt(id),
    inspection_round: round,
    overall_judgment_code: judgment,
    reinspection_reason_code: null,
    inspection_result_lot: lotIds.map((lotId) => ({ lot: { lot_id: BigInt(lotId) } })),
  }) as unknown as Row;

describe('lotJudgmentViews — 판정 안 고른 결과(임시 저장)는 적용 검사에서 빠진다(#493)', () => {
  const lots = [
    { lot_id: 1n, lot_no: 'L-1' },
    { lot_id: 2n, lot_no: 'L-2' },
  ];

  it('판정 있는 최신 결과를 쓰고, 그 뒤의 판정 빈 결과는 무시한다', () => {
    const views = lotJudgmentViews(lots, [result(10, 1, 'ACCEPTED', [1]), result(11, 2, null, [1, 2])], new Map());
    expect(views[0]).toMatchObject({ lotId: 1, judgmentCode: 'ACCEPTED', resultSeqNo: 1, superseded: [] });
    expect(views[1]).toMatchObject({ lotId: 2, judgmentCode: null, resultSeqNo: null });
  });

  it('판정이 생기면 그 결과가 적용 검사가 된다', () => {
    const views = lotJudgmentViews(lots, [result(10, 1, 'ACCEPTED', [1]), result(11, 2, 'HELD', [1])], new Map());
    expect(views[0]).toMatchObject({ judgmentCode: 'HELD', resultSeqNo: 2, superseded: [{ resultSeqNo: 1 }] });
  });
});
