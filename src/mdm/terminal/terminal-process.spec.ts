import { ContractException } from '../../common/errors';
import { assertProcesses } from './terminal.service';

function errorsOf(run: () => void): unknown[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ContractException) return (error.getResponse() as { errors: unknown[] }).errors;
    throw error;
  }
  return [];
}

describe('assertProcesses — 단말 공정 매핑 줄 검증', () => {
  it('1단계(omf-all-around#402) — 기능을 하나도 켜지 않은 줄도 통과한다(배정하면 모든 기능이 켜진다)', () => {
    expect(errorsOf(() => assertProcesses([{ processId: 1 }, { processId: 2, canPrintLabel: false }]))).toEqual([]);
  });

  it('같은 공정 중복은 그대로 UNIQUE_VIOLATION 이다', () => {
    const errors = errorsOf(() => assertProcesses([{ processId: 1, canStartWork: true }, { processId: 1 }]));

    expect(errors).toEqual([
      expect.objectContaining({ field: 'items[1].processId', code: 'UNIQUE_VIOLATION' }),
    ]);
  });
});
