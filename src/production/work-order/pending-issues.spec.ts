import { Prisma } from '@prisma/client';

import { transferCoverage } from '../../core/material-issue/planned-stock';
import { PrismaService } from '../../prisma/prisma.service';
import { pendingIssuesOf } from './pending-issues';

jest.mock('../../core/material-issue/planned-stock', () => ({ transferCoverage: jest.fn() }));

it('같은 품목도 줄마다 출고와 넘김 몫을 모두 빼고 양수가 남은 줄만 돌려준다', async () => {
  const lines = [1n, 2n, 3n].map((id) => ({
    material_issue_request_line_id: id, item_id: 5n, item: {}, uom_id: 6n, uom: {},
    requested_qty: new Prisma.Decimal(100), issued_qty: new Prisma.Decimal(40),
    material_issue_request: { material_issue_request_id: id },
  }));
  const prisma = { material_issue_request_line: { findMany: jest.fn().mockResolvedValue(lines) } } as unknown as PrismaService;
  jest.mocked(transferCoverage).mockResolvedValue(new Map([[1n, new Prisma.Decimal(100)], [2n, new Prisma.Decimal(60)], [3n, new Prisma.Decimal(20)]]));
  expect(await pendingIssuesOf(prisma, 7n)).toEqual([expect.objectContaining({ materialIssueRequestId: 3, remainingQty: 40 })]);
  expect(transferCoverage).toHaveBeenCalledWith(prisma, [7n]);
});
