import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { MaterialReturnQueryService } from './material-return-query.service';
import { issueCandidates } from './return-attribution';
import { loadItemRooms } from './return-room-load';
import { returnWorkOrderLots, returnWorkOrders } from './return-work-orders';

jest.mock('./return-work-orders', () => ({ ...jest.requireActual('./return-work-orders'), returnWorkOrders: jest.fn(), returnWorkOrderLots: jest.fn() }));
jest.mock('./return-room-load');
jest.mock('./return-attribution', () => ({ ...jest.requireActual('./return-attribution'), issueCandidates: jest.fn() }));

describe('W/O 로 찾기 — 생산 POP 반납 미입고 범위 (#1866)', () => {
  it('W/O 별로 거른 뒤 요약·정렬·쪽 나누기를 하고 전량 입고된 W/O 는 뺀다', async () => {
    const qty = new Prisma.Decimal(10);
    const lots = [1n, 2n, 1n, 3n].map((work_order_id, i) => ({
      work_order_id, lot_id: BigInt(i + 1), goods_issue_line_id: BigInt(i + 1), issued_at: new Date(1000 * i),
      issue_qty: qty, returnable: qty, material_item_id: BigInt(i + 1), material_item_code: String(i), material_item_name: String(i),
    }));
    const rows = [1n, 2n, 3n].map((work_order_id) => ({
      work_order_id, work_order_no: String(work_order_id), item_id: 1n, item_code: 'P', item_name: 'P',
      process_name: null, line_name: null, process_name_vi: null, line_name_vi: null,
    }));
    const unprinted = new Set([3n]);
    jest.mocked(returnWorkOrders).mockResolvedValue({ rows, lots, unprinted });
    jest.mocked(returnWorkOrderLots).mockResolvedValue({ lots: [lots[0], lots[2]], unprinted });
    jest.mocked(loadItemRooms).mockImplementation(async (_db, items) => new Map([...items.keys()].map((id) => [id, { items: new Map(), discardedLots: new Map() }])));
    const pending = new Prisma.Decimal(3);
    const issues: Awaited<ReturnType<typeof issueCandidates>> = lots.map((lot, i) => ({
      lotId: lot.lot_id, goodsIssueLineId: lot.goods_issue_line_id, issuedAt: lot.issued_at, issueQty: qty, uomId: 1n,
      issueStatusCode: 'POSTED', cancelled: false, requestTypeCode: 'WORK_ORDER', workOrderId: lot.work_order_id,
      workOrderNo: String(lot.work_order_id), sourceWarehouseId: 1n, destinationLocationId: null, transfers: [], returns: [],
      fieldReturns: i < 2 ? [{ workOrderId: lot.work_order_id, qty: pending }] : [],
    }));
    jest.mocked(issueCandidates).mockResolvedValue(issues);
    const facts = lots.map(({ lot_id }) => ({
      lot_id, lot_no: String(lot_id), item: { item_id: lot_id, item_code: String(lot_id), item_name: String(lot_id) },
      uom: { uom_id: 1n, uom_code: 'EA', decimal_scale: 0 },
    }));
    const prisma = {
      lot: { findMany: jest.fn().mockResolvedValue(facts) },
      work_order: { findUnique: jest.fn().mockResolvedValue({ production_line: null }) },
    } as unknown as PrismaService;
    const service = new MaterialReturnQueryService(prisma, { finalizedWorkOrders: jest.fn().mockResolvedValue(new Set()) });
    const scope = 'fieldReturn';
    expect((await service.workOrders(null, {})).items[1]).toMatchObject({
      workOrderId: 1, returnableLotCount: 2, unprintedLotCount: 1, returnableMaterial: { otherItemCount: 1 },
    });
    expect((await service.workOrderLots(null, 1)).items).toHaveLength(2);
    expect(await service.workOrderLots(null, 1, scope)).toMatchObject({ items: [{ lotId: 1, fieldReturnPendingQty: 3, returnableQty: 10 }] });
    expect(await service.workOrders(null, { scope, size: 1, page: 2 })).toMatchObject({
      page: { total: 2 }, items: [{
        workOrderId: 1, returnableLotCount: 1, unprintedLotCount: 0, lastIssuedAt: lots[0].issued_at.toISOString(),
        returnableMaterial: { item: { itemId: 1 }, otherItemCount: 0 },
      }],
    });
    issues[0].returns.push({ workOrderId: 1n, qty: pending });
    expect(await service.workOrders(null, { scope })).toMatchObject({ page: { total: 1 }, items: [{ workOrderId: 2 }] });
    expect(await service.workOrderLots(null, 1, scope)).toEqual({ items: [] });
  });
});
