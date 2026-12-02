import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { DISPOSAL_ALREADY_REQUESTED, assertNoLiveDisposal } from './disposal-duplicate';

const txReturning = (rows: { requested: boolean }[]) => {
  const queryRawUnsafe = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
  return { tx: { $queryRawUnsafe: queryRawUnsafe } as unknown as Prisma.TransactionClient, queryRawUnsafe };
};

describe('폐기 요청 중복 방지 (omf-all-around#375)', () => {
  it('살아 있는 폐기 요청이 없으면 통과하고, 판정 행을 먼저 잠근 뒤 다음 문장에서 본다', async () => {
    const { tx, queryRawUnsafe } = txReturning([{ requested: false }]);
    await expect(assertNoLiveDisposal(tx, 7)).resolves.toBeUndefined();
    const [lockSql, lockId] = queryRawUnsafe.mock.calls[0] as [string, number];
    expect(lockSql).toContain('FOR UPDATE');
    expect(lockSql).not.toContain('goods_issue');
    expect(lockId).toBe(7);
    const [checkSql, id] = queryRawUnsafe.mock.calls[1] as [string, number];
    expect(checkSql).not.toContain('FOR UPDATE');
    expect(checkSql).toContain("rgi.source_document_type_code = 'DISPOSITION_DECISION'");
    expect(id).toBe(7);
  });

  it('⛔ 이미 요청이 있으면 409 DISPOSAL_ALREADY_REQUESTED 다', async () => {
    const { tx } = txReturning([{ requested: true }]);
    const error = await assertNoLiveDisposal(tx, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).conflict.code).toBe(DISPOSAL_ALREADY_REQUESTED);
  });
});
