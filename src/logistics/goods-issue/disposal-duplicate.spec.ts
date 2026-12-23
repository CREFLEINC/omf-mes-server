import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import {
  DISPOSAL_ALREADY_REQUESTED,
  assertNoLiveDisposal,
  assertNoLiveReceiptDisposal,
  assertNoOtherLiveDisposal,
} from './disposal-duplicate';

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

describe('입고 전표에서 보낸 폐기 요청의 중복 방지 (omf-all-around#521)', () => {
  const input = { sourceDocumentTypeCode: 'GOODS_RECEIPT', issueTypeCode: 'OTHER', goodsReceiptId: 9n, lotIds: [17n] };
  const receiptTx = (live: { goods_issue_no: string }[]) => {
    const queryRaw = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(live);
    return { tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient, queryRaw };
  };

  it('진행 중인 요청이 없으면 통과하고, 입고 전표를 먼저 잠근 뒤 다음 문장에서 본다', async () => {
    const { tx, queryRaw } = receiptTx([]);
    await expect(assertNoLiveReceiptDisposal(tx, input)).resolves.toBeUndefined();
    const sqlOf = (call: number) => (queryRaw.mock.calls[call] as [string[]])[0].join('?');
    expect(sqlOf(0)).toContain('FOR UPDATE');
    expect(sqlOf(0)).not.toContain('goods_issue');
    expect(sqlOf(1)).not.toContain('FOR UPDATE');
  });

  it('⛔ 진행 중인 요청이 있으면 그 번호를 담아 409 DISPOSAL_ALREADY_REQUESTED 다', async () => {
    const { tx } = receiptTx([{ goods_issue_no: 'GI-1' }]);
    const error = await assertNoLiveReceiptDisposal(tx, input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).conflict.code).toBe(DISPOSAL_ALREADY_REQUESTED);
    expect((error as ConflictException).conflict.message).toContain('GI-1');
  });

  it.each([{ issueTypeCode: 'SUPPLIER_RETURN' }, { sourceDocumentTypeCode: 'PICKING_ORDER' }])(
    '폐기 요청이 아닌 출고는 보지 않는다 (%o)',
    async (over) => {
      const { tx, queryRaw } = receiptTx([{ goods_issue_no: 'GI-1' }]);
      await expect(assertNoLiveReceiptDisposal(tx, { ...input, ...over })).resolves.toBeUndefined();
      expect(queryRaw).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['REJECTED', true],
    ['PENDING', false],
  ])('처분 판정 원천은 결재가 %s 인 전표를 상신할 때 다른 요청을 보는가 = %s', async (status, checks) => {
    const queryRawUnsafe = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ requested: true }]);
    const tx = {
      $queryRawUnsafe: queryRawUnsafe,
      goods_issue: {
        findUnique: async () => ({
          issue_type_code: 'OTHER',
          source_document_type_code: 'DISPOSITION_DECISION',
          source_document_id: 7n,
          approval_request_id: 3n,
          goods_issue_line: [],
        }),
      },
      approval_request: { findUnique: async () => ({ status_code: status }) },
    } as unknown as Prisma.TransactionClient;
    const result = assertNoOtherLiveDisposal(tx, 1n);
    if (checks) await expect(result).rejects.toBeInstanceOf(ConflictException);
    else await expect(result).resolves.toBeUndefined();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(checks ? 2 : 0);
  });
});
