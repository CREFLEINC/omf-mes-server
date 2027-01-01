import { Prisma } from '@prisma/client';

import { notInWarehouseReason } from './not-in-warehouse-reason';

describe('notInWarehouseReason', () => {
  const query = jest.fn();
  const findFirst = jest.fn();
  const findUnique = jest.fn().mockResolvedValue({ issue_request_no: 'M' });
  const tx = { $queryRaw: query, goods_issue_line: { findFirst }, material_issue_request: { findUnique } } as unknown as Prisma.TransactionClient;

  beforeEach(() => {
    query.mockResolvedValue([]);
    findFirst.mockReset();
  });

  it('다른 창고가 있으면 출고 이력을 조회하지 않는다', async () => {
    query.mockResolvedValue([{ warehouseCode: 'A', warehouseName: '자재' }]);
    expect(await notInWarehouseReason(tx, 1n, 2n)).toEqual({ whereCode: 'OTHER_WAREHOUSE', warehouseCode: 'A', warehouseName: '자재' });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('최근 전기 출고 라인에서 피킹 지시 번호와 출고 요청 번호를 찾는다', async () => {
    findFirst.mockResolvedValue({ goods_issue: { goods_issue_no: 'G' }, picking_line: { picking_order: { picking_order_no: 'P', source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: 3n } } });
    expect(await notInWarehouseReason(tx, 1n, 2n)).toEqual({ whereCode: 'ISSUED', goodsIssueNo: 'G', pickingOrderNo: 'P', issueRequestNo: 'M' });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { lot_id: 2n, goods_issue: { status_code: 'POSTED' } },
      orderBy: [{ goods_issue: { issued_at: 'desc' } }, { goods_issue_id: 'desc' }, { goods_issue_line_id: 'desc' }],
    }));
  });

  it('피킹 없이 출고했으면 피킹 지시 번호 키를 뺀다', async () => {
    findFirst.mockResolvedValue({ goods_issue: { goods_issue_no: 'G' }, picking_line: null });
    expect(await notInWarehouseReason(tx, 1n, 2n)).toStrictEqual({ whereCode: 'ISSUED', goodsIssueNo: 'G' });
  });

  it('보유 창고와 전기 출고가 모두 없으면 재고 없음', async () => {
    findFirst.mockResolvedValue(null);
    expect(await notInWarehouseReason(tx, 1n, 2n)).toStrictEqual({ whereCode: 'NO_STOCK' });
  });
});
