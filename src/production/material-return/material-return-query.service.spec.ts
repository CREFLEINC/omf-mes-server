import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { COUNT_ALL_UNDER, MaterialReturnQueryService } from './material-return-query.service';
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
      work_order: { findUnique: jest.fn().mockResolvedValue({ production_line: null }), count: jest.fn().mockResolvedValue(3) },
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
    expect(await service.fieldReturnLotCount(1n, 7n)).toBe(2);
    expect(returnWorkOrders).toHaveBeenLastCalledWith(prisma, 1n, expect.objectContaining({ scope, issueWarehouseId: 7n }));
    issues[2].fieldReturns.push({ workOrderId: 1n, qty: pending });
    expect(await service.fieldReturnLotCount(1n, null)).toBe(3);
    issues[2].fieldReturns.pop();
    issues[0].returns.push({ workOrderId: 1n, qty: pending });
    expect(await service.fieldReturnLotCount(1n, null)).toBe(1);
    expect(await service.workOrders(null, { scope })).toMatchObject({ page: { total: 1 }, items: [{ workOrderId: 2 }] });
    expect(await service.workOrderLots(null, 1, scope)).toEqual({ items: [] });
  });
});

describe('W/O 로 찾기 — 기간 없이 부르면 최근 출고부터', () => {
  const qty = new Prisma.Decimal(10);
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  /** W/O 하나에 LOT 하나 — `ages` 는 며칠 전에 나갔는지. 서버처럼 기간 시작보다 하루 이른 것까지 낸다. */
  function serviceWith(ages: number[]) {
    const all = ages.map((age, i) => ({
      work_order_id: BigInt(i + 1), lot_id: BigInt(i + 1), goods_issue_line_id: BigInt(i + 1), issued_at: daysAgo(age),
      issue_qty: qty, returnable: qty, material_item_id: 1n, material_item_code: 'M', material_item_name: 'M',
    }));
    const read = jest.mocked(returnWorkOrders).mockReset().mockImplementation(async (_db, _plant, { issuedFrom }) => {
      const lots = all.filter((lot) => issuedFrom === undefined || lot.issued_at.getTime() >= Date.parse(issuedFrom) - 86_400_000);
      const rows = lots.map(({ work_order_id }) => ({
        work_order_id, work_order_no: String(work_order_id), item_id: 1n, item_code: 'P', item_name: 'P',
        process_name: null, line_name: null, process_name_vi: null, line_name_vi: null,
      }));
      return { rows, lots, unprinted: new Set<bigint>() };
    });
    jest.mocked(loadItemRooms).mockImplementation(async (_db, items) => new Map([...items.keys()].map((id) => [id, { items: new Map(), discardedLots: new Map() }])));
    const prisma = {
      lot: { findMany: jest.fn().mockImplementation(async ({ where }: { where: { lot_id: { in: bigint[] } } }) => where.lot_id.in.map((lot_id) => ({
        lot_id, lot_no: String(lot_id), item: { item_id: 1n, item_code: 'M', item_name: 'M' }, uom: { uom_id: 1n, uom_code: 'EA', decimal_scale: 0 },
      }))) },
      work_order: { count: jest.fn().mockResolvedValue(Math.min(ages.length, COUNT_ALL_UNDER)) },
    } as unknown as PrismaService;
    return { read, all, service: new MaterialReturnQueryService(prisma, { finalizedWorkOrders: jest.fn().mockResolvedValue(new Set()) }) };
  }
  const times = (n: number, age: number) => Array.from({ length: n }, () => age);

  it('창고 없는 단말은 기본 쪽 크기 50을 넘는 오래된 현장 반납 LOT까지 센다', async () => {
    const { read, all, service } = serviceWith([...times(50, 3), 900]);
    jest.mocked(issueCandidates).mockResolvedValueOnce(all.map((lot) => ({
      lotId: lot.lot_id, goodsIssueLineId: lot.goods_issue_line_id, issuedAt: lot.issued_at, issueQty: qty, uomId: 1n,
      issueStatusCode: 'POSTED', cancelled: false, requestTypeCode: 'WORK_ORDER', workOrderId: lot.work_order_id,
      workOrderNo: String(lot.work_order_id), sourceWarehouseId: 1n, destinationLocationId: null, transfers: [], returns: [],
      fieldReturns: [{ workOrderId: lot.work_order_id, qty }],
    })));
    expect(await service.fieldReturnLotCount(1n, null)).toBe(51);
    expect(read).toHaveBeenCalledWith(expect.anything(), 1n, expect.objectContaining({ issueWarehouseId: undefined }));
  });

  it('볼 쪽이 차면 멈추고 더 있음을 알린다 — 뒤쪽을 보면 더 읽어 이어진다', async () => {
    // 7일 창이 시작되기 한 시간 전 — SQL 이 넉넉히 읽어 와도 그 창의 줄로 세면 안 된다(같은 때의 다른 W/O 를 빠뜨렸을 수 있다).
    const justBefore = 7 + ((Date.now() % 86_400_000) + 3_600_000) / 86_400_000;
    const { read, service } = serviceWith([...times(COUNT_ALL_UNDER, 3), justBefore, ...times(COUNT_ALL_UNDER, 20)]);
    const first = await service.workOrders(null, { size: 200 });
    expect(first.page).toMatchObject({ total: COUNT_ALL_UNDER, totalCapped: true });
    expect(read).toHaveBeenCalledTimes(1);
    const sixth = await service.workOrders(null, { size: 200, page: 6 });
    expect(sixth.items).toHaveLength(200);
    expect(sixth.items[0].workOrderId).toBe(COUNT_ALL_UNDER + 1);
    expect(sixth.page.total).toBe(2 * COUNT_ALL_UNDER + 1);
  });

  it('끝까지 읽었거나 W/O 가 적으면 전체 건수 그대로이고 더 있음 표시가 없다', async () => {
    const old = serviceWith([...times(COUNT_ALL_UNDER, 3), 900]);
    expect((await old.service.workOrders(null, { size: 200, page: 6 })).page).toEqual({ page: 6, size: 200, total: COUNT_ALL_UNDER + 1 });
    const few = serviceWith([3, 900]);
    expect((await few.service.workOrders(null, {})).page).toEqual({ page: 1, size: 50, total: 2 });
    expect(few.read).toHaveBeenCalledTimes(1);
  });
});
