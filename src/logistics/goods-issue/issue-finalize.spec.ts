import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { finalizeIssue } from './issue-finalize';
import { followUpIssue } from './issue-followup';
import { assertPickingRemainder } from './issue-picking-remainder';
import { PostIssueInput, postIssue } from './issue-posting';

jest.mock('./issue-followup');
jest.mock('./issue-picking-remainder');
jest.mock('./issue-posting');

const input: PostIssueInput = {
  header: { goodsIssueId: 1n, goodsIssueNo: 'GI-TEST', issueTypeCode: 'PRODUCTION', sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: 2n, sourceWarehouseId: 3n, destinationTypeCode: null, destinationId: null },
  lines: [], businessDate: '2026-12-20', occurredAt: new Date('2026-12-20T00:00:00Z'),
};
const posting = {} as InventoryPostingService;
const state = {} as DocumentStateService;

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(assertPickingRemainder).mockResolvedValue(undefined);
  jest.mocked(postIssue).mockResolvedValue(undefined);
  jest.mocked(followUpIssue).mockResolvedValue(undefined);
});

function fixture(count = 1) {
  const update = jest.fn().mockResolvedValue({});
  const updateMany = jest.fn().mockResolvedValue({ count });
  return { update, updateMany, tx: { goods_issue: { update, updateMany } } as unknown as Prisma.TransactionClient };
}

it('원장 반영 실패 시 확정 상태와 요청 기출고는 갱신하지 않는다', async () => {
  const { tx, update, updateMany } = fixture();
  jest.mocked(postIssue).mockRejectedValue(new Error('posting failed'));
  await expect(finalizeIssue(tx, posting, state, input, { kind: 'NEW', appUserId: undefined })).rejects.toThrow('posting failed');
  expect(update).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
  expect(followUpIssue).not.toHaveBeenCalled();
});

it('버전 조건 갱신이 0행이면 기출고 가산 전에 충돌을 전파한다', async () => {
  const { tx, updateMany } = fixture(0);
  await expect(finalizeIssue(tx, posting, state, input, { kind: 'REGISTERED', version: 4, appUserId: 7 })).rejects.toThrow();
  expect(updateMany).toHaveBeenCalledWith({
    where: { goods_issue_id: 1n, version_no: 4 },
    data: { status_code: 'POSTED', in_transit: false, version_no: { increment: 1 }, updated_by: 7n, posted_at: expect.any(Date), posted_by: 7n, posted_worker_id: null },
  });
  expect(followUpIssue).not.toHaveBeenCalled();
});

it('POSTED 저장 실패 시에도 원천 갱신 없이 호출자 tx로 오류를 전파한다', async () => {
  const { tx, update } = fixture();
  update.mockRejectedValue(new Error('status failed'));
  await expect(finalizeIssue(tx, posting, state, input, { kind: 'NEW', appUserId: 7 })).rejects.toThrow('status failed');
  expect(followUpIssue).not.toHaveBeenCalled();
});

it.each(['NEW', 'WHOLE_LOT'] as const)('%s: 분할 정책을 적용하되 기출고 검사를 생략하지 않는다', async (kind) => {
  const { tx, update, updateMany } = fixture();
  await finalizeIssue(tx, posting, state, input, { kind, appUserId: undefined });
  expect(assertPickingRemainder).toHaveBeenCalledWith(tx, 'PICKING_ORDER', 2n, input.lines);
  expect(postIssue).toHaveBeenCalledWith(tx, posting, expect.objectContaining({ splitPartial: kind === 'NEW', inTransit: false }), undefined);
  if (kind === 'WHOLE_LOT') expect(jest.mocked(postIssue).mock.calls[0][2].splitPickedRows).toBe(true);
  else expect(jest.mocked(postIssue).mock.calls[0][2].splitPickedRows).toBeUndefined();
  expect(jest.mocked(postIssue).mock.calls[0][2].splitWholeRows).toBeUndefined();
  expect(update).toHaveBeenCalledWith({ where: { goods_issue_id: 1n }, data: { status_code: 'POSTED', in_transit: false } });
  expect(updateMany).not.toHaveBeenCalled();
  expect(followUpIssue).toHaveBeenCalledTimes(1);
});

it('통째 출고도 피킹 잔량 검증에 실패하면 원장·확정·기출고 처리를 하지 않는다', async () => {
  const { tx, update } = fixture();
  jest.mocked(assertPickingRemainder).mockRejectedValue(new Error('remainder exceeded'));
  await expect(finalizeIssue(tx, posting, state, input, { kind: 'WHOLE_LOT', appUserId: undefined })).rejects.toThrow('remainder exceeded');
  expect(postIssue).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(followUpIssue).not.toHaveBeenCalled();
});
