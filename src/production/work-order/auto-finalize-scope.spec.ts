import { autoFinalizeSummaryOf, matchesAutoFinalize } from './auto-finalize-scope';
import { AutoFinalizeView } from './auto-finalize-status';

const view = (stateCode: AutoFinalizeView['stateCode'], ...codes: AutoFinalizeView['reasons'][number]['reasonCode'][]): AutoFinalizeView =>
  ({ stateCode, reasons: codes.map((reasonCode) => ({ reasonCode })) });

describe('자동 최종 마감 거르기·합계 (사용자 결정 2026-12-22)', () => {
  it('합계는 모든 상태·이유를 정해진 순서로 0 까지 내고, 이유가 둘인 W/O 는 양쪽에 센다', () => {
    const summary = autoFinalizeSummaryOf([
      view('BLOCKED', 'CONSUMPTION_SURPLUS', 'INPUT_UNCONFIRMED'), view('BLOCKED', 'CONSUMPTION_SURPLUS'), view('SCHEDULED'),
    ]);
    expect(summary.waitingCount).toBe(3);
    expect(summary.stateCounts).toEqual([
      { stateCode: 'OFF', count: 0 }, { stateCode: 'BLOCKED', count: 2 }, { stateCode: 'ERROR', count: 0 },
      { stateCode: 'SCHEDULED', count: 1 }, { stateCode: 'NEXT_RUN', count: 0 },
    ]);
    expect(summary.reasonCounts.filter((row) => row.count > 0)).toEqual([
      { reasonCode: 'CONSUMPTION_SURPLUS', count: 2 }, { reasonCode: 'INPUT_UNCONFIRMED', count: 1 },
    ]);
    expect(summary.reasonCounts.map((row) => row.reasonCode)).toEqual([
      'ISSUE_CANCEL_PENDING', 'CONSUMPTION_SURPLUS', 'CONSUMPTION_SHORTAGE', 'UOM_UNCONVERTIBLE',
      'INPUT_UNCONFIRMED', 'RETURN_NOT_RECEIVED', 'WIP_INPUT_SHORTAGE', 'OPEN_SESSION',
    ]);
  });

  it('상태와 이유를 함께 주면 둘 다 맞는 것만', () => {
    const blocked = view('BLOCKED', 'CONSUMPTION_SURPLUS');
    expect(matchesAutoFinalize(blocked, { autoFinalizeReasonCode: 'CONSUMPTION_SURPLUS' })).toBe(true);
    expect(matchesAutoFinalize(blocked, { autoFinalizeReasonCode: 'INPUT_UNCONFIRMED' })).toBe(false);
    expect(matchesAutoFinalize(blocked, { autoFinalizeStateCode: 'OFF', autoFinalizeReasonCode: 'CONSUMPTION_SURPLUS' })).toBe(false);
    expect(matchesAutoFinalize(view('OFF', 'CONSUMPTION_SURPLUS'), { autoFinalizeStateCode: 'OFF', autoFinalizeReasonCode: 'CONSUMPTION_SURPLUS' })).toBe(true);
  });
});
