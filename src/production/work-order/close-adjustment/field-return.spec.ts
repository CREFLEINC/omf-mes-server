import { assertFieldReturnCancellable } from './close-adjustment.service';

describe('POP 현장 반납(사용자 결정 2026-12-25 · #1855)', () => {
  it('LOT 잠금 뒤 이미 받은 반납 취소는 409 로 막는다', async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ received: true }]);
    await expect(assertFieldReturnCancellable({ $queryRaw: query } as never, 1n, 2n, 3n)).rejects.toMatchObject({
      status: 409, conflict: { message: '창고에서 이미 반납 입고한 반납은 취소할 수 없습니다.' },
    });
    expect(query.mock.calls[0][0].join('?')).toContain('FOR NO KEY UPDATE');
  });
});
