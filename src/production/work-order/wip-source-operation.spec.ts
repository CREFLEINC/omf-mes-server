import { previousOperation } from './wip-source-operation';

const op = (seq: number, processId: bigint, subcontract = false) => ({
  operation_seq: seq, is_subcontract: subcontract, process: { process_id: processId, process_code: `P${seq}`, process_name: `공정 ${seq}`, name_vi: seq === 20 ? 'Gia công' : null },
});

describe('반제품 앞 공정 (피처 018 FR-009a · K-3)', () => {
  it('FR-009a — 순번이 작은 것 중 가장 큰 공정이 바로 앞 공정이다(순번 차이·Routing 순서와 상관없이)', () => {
    expect(previousOperation([op(30, 3n), op(10, 1n), op(20, 2n)], 30)).toEqual({
      operationSeq: 20, processId: 2n, processCode: 'P20', processName: '공정 20', processNameVi: 'Gia công',
    });
  });

  it('US5-5·US2-5 — 첫 공정(앞 공정 없음)은 null', () => {
    expect(previousOperation([op(10, 1n), op(20, 2n)], 10)).toBeNull();
  });

  it('K-3 — 바로 앞 공정이 외주면 null(그보다 앞 공정이 있어도)', () => {
    expect(previousOperation([op(10, 1n), op(20, 2n, true), op(30, 3n)], 30)).toBeNull();
  });

  it('K-3·Q32 — 선후행(선택 마스터)은 보지 않는다: Routing 공정 줄만으로 앞 공정이 있다', () => {
    expect(previousOperation([op(10, 1n), op(20, 2n)], 20)).toMatchObject({ operationSeq: 10, processId: 1n });
  });
});
