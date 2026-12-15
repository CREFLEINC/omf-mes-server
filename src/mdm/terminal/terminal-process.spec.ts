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
  const ALL_OFF = {
    canStartWork: false, canCompleteWork: false, canCloseWorkOrder: false, canInputMaterial: false, canInputResult: false,
    canInputInspection: false, canPrintLabel: false, canCancelInput: false, canReturnMaterial: false,
  };

  it('⛔ 기능 9개를 모두 끈 줄은 그 줄을 짚어 INVALID 다', () => {
    const errors = errorsOf(() => assertProcesses([{ processId: 1 }, { processId: 2, ...ALL_OFF }]));

    expect(errors).toEqual([
      expect.objectContaining({ field: 'items[1]', code: 'INVALID', message: '기능을 하나 이상 켜세요.' }),
    ]);
  });

  it('하나만 켜도 통과한다 — 작업지시 마감 하나만이어도', () => {
    expect(errorsOf(() => assertProcesses([{ processId: 1, ...ALL_OFF, canCloseWorkOrder: true }]))).toEqual([]);
  });

  it('빠진 칸은 켬으로 본다 — 끈 칸이 있어도 빠진 칸이 남으면 통과한다', () => {
    const { canReturnMaterial: _omitted, ...rest } = ALL_OFF;

    expect(errorsOf(() => assertProcesses([{ processId: 1 }, { processId: 2, ...rest }]))).toEqual([]);
  });

  it('같은 공정 중복은 그대로 UNIQUE_VIOLATION 이다', () => {
    const errors = errorsOf(() => assertProcesses([{ processId: 1, canStartWork: true }, { processId: 1 }]));

    expect(errors).toEqual([
      expect.objectContaining({ field: 'items[1].processId', code: 'UNIQUE_VIOLATION' }),
    ]);
  });
});
