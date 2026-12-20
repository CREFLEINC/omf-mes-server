import { DocumentStateService } from '../../src/core/document-state';

/** 원장·POSTED·요청 가산 뒤 지시서 닫기에 실패시켜 같은 tx의 원자성을 검증한다. */
export async function withFailingPickingClose(state: DocumentStateService, run: () => Promise<void>): Promise<void> {
  const original = state.assertTransition.bind(state);
  let reached = false;
  const spy = jest.spyOn(state, 'assertTransition').mockImplementation((...args) => {
    if (args[1] === 'picking-issue') {
      reached = true;
      throw new Error('E2E_PICKING_CLOSE_FAILURE');
    }
    return original(...args);
  });
  try {
    await run();
    expect(reached).toBe(true);
  } finally {
    spy.mockRestore();
  }
}
