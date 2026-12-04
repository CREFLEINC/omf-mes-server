import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import {
  InventoryCountQueryService,
  blockedReason,
  inventoryCountLineWhere,
  inventoryCountSummary,
  inventoryCountWhere,
} from './inventory-count-query.service';

describe('재고 실사 조회 규칙', () => {
  it('목록 필터 전건이 자기 컬럼으로 가고 날짜 양끝은 포함한다', () => {
    expect(
      inventoryCountWhere({
        warehouseId: '7',
        plannedDateFrom: '2026-09-01',
        plannedDateTo: '2026-09-30',
        countTypeCode: 'CYCLE',
        statusCode: 'COMPLETED',
        inProgressOnly: 'true',
      }),
    ).toEqual({
      warehouse_id: 7,
      count_type_code: 'CYCLE',
      status_code: 'COMPLETED',
      AND: [{ status_code: 'IN_PROGRESS' }],
      planned_date: {
        gte: new Date('2026-09-01T00:00:00.000Z'),
        lte: new Date('2026-09-30T00:00:00.000Z'),
      },
    });
  });

  it('범위(#375) — 담긴 품목의 유형으로 거르고 진행 중 조건과 함께 AND 로 묶는다', () => {
    expect(inventoryCountWhere({ itemTypeCode: 'RAW_MATERIAL,SUBSIDIARY_MATERIAL', inProgressOnly: true })).toEqual({
      AND: [
        { status_code: 'IN_PROGRESS' },
        { inventory_count_line: { some: { item: { item_type_code: { in: ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL'] } } } } },
      ],
    });
    expect(inventoryCountWhere({})).toEqual({});
  });

  it('라인 필터는 미실사와 차이를 counted 축으로 각각 좁히고, 차이는 조정 전표에 담긴 줄을 뺀다(#411)', () => {
    expect(
      inventoryCountLineWhere(9n, {
        locationId: '17',
        itemId: 27,
        uncountedOnly: true,
        varianceOnly: 'true',
      }),
    ).toEqual({
      inventory_count_id: 9n,
      location_id: 17,
      item_id: 27,
      AND: [
        { counted: false },
        {
          counted: true,
          variance_qty: { not: 0 },
          inventory_adjustment_line: { none: { inventory_adjustment: { status_code: { not: 'CANCELLED' } } } },
        },
      ],
    });
  });

  it.each([
    ['COMPLETED', 4, 3, 'ALREADY_CLOSED'],
    ['PLANNED', 4, 3, 'STATE_LOCKED'],
    ['IN_PROGRESS', 4, 3, 'COUNT_REMAINING'],
    ['IN_PROGRESS', 0, 3, 'VARIANCE_UNADJUSTED'],
    ['IN_PROGRESS', 0, 0, null],
  ])('마감 사유 우선순위 — %s/%i/%i → %s', (status, uncounted, unadjusted, expected) => {
    expect(blockedReason(status, uncounted, unadjusted)).toBe(expected);
  });

  it('요약은 전체·계수·차이·POSTED 미연결 차이를 따로 세고 한 판정을 쓴다', async () => {
    const calls: unknown[] = [];
    const counts = [5, 4, 2, 1];
    const prisma = {
      inventory_count_line: {
        count: async (input: unknown) => {
          calls.push(input);
          return counts[calls.length - 1];
        },
      },
    } as unknown as Prisma.TransactionClient;

    await expect(inventoryCountSummary(prisma, 19n, 'IN_PROGRESS')).resolves.toEqual({
      plannedCount: 5,
      countedCount: 4,
      uncountedCount: 1,
      varianceCount: 2,
      closable: false,
      closeBlockedReasonCode: 'COUNT_REMAINING',
    });
    expect(calls[3]).toEqual({
      where: {
        inventory_count_id: 19n,
        counted: true,
        variance_qty: { not: 0 },
        inventory_adjustment_line: {
          none: { inventory_adjustment: { status_code: 'POSTED' } },
        },
      },
    });
  });

  it('목록 정렬은 계획일과 PK 모두 내림차순이고 페이지 경계를 적용한다', async () => {
    let find: Record<string, unknown> | undefined;
    const prisma = {
      inventory_count: {
        findMany: async (input: Record<string, unknown>) => {
          find = input;
          return [];
        },
        count: async () => 0,
      },
    } as unknown as PrismaService;
    const service = new InventoryCountQueryService(prisma);

    await expect(service.list({ page: 2, size: 3 })).resolves.toEqual({
      items: [],
      page: { page: 2, size: 3, total: 0 },
    });
    expect(find).toMatchObject({
      orderBy: [{ planned_date: 'desc' }, { inventory_count_id: 'desc' }],
      skip: 3,
      take: 3,
    });
  });

  it.each([
    ['plannedDate,asc', 'asc'],
    ['plannedDate,desc', 'desc'],
    ['plannedDate', 'desc'],
  ] as const)('목록 정렬 %s 는 계획일과 PK 를 %s 로 잇는다(#393)', async (sort, direction) => {
    let find: Record<string, unknown> | undefined;
    const prisma = {
      inventory_count: {
        findMany: async (input: Record<string, unknown>) => {
          find = input;
          return [];
        },
        count: async () => 0,
      },
    } as unknown as PrismaService;

    await new InventoryCountQueryService(prisma).list({ sort });

    expect(find).toMatchObject({
      orderBy: [{ planned_date: direction }, { inventory_count_id: direction }],
    });
  });

  it('세지 않은 줄의 장부는 지금 재고로, 센 줄은 센 때 장부로 보인다(omf-all-around#411)', async () => {
    const line = (id: bigint, lotId: bigint, counted: boolean) => ({
      inventory_count_line_id: id, inventory_count_id: 1n, line_no: Number(id), location_id: 70n, item_id: 21n,
      lot_id: lotId, uom_id: 1n, system_qty: new Prisma.Decimal(500), counted_qty: new Prisma.Decimal(counted ? 400 : 0),
      variance_qty: new Prisma.Decimal(counted ? -100 : -500), variance_reason_code: null, counted_by: null,
      counted_at: new Date('2026-12-03T00:00:00Z'), counted,
      item: { item_code: 'ITEM-21', item_name: '합성' }, lot: { lot_no: `LOT-${String(lotId)}` }, location: { location_code: 'L-70' },
    });
    const prisma = {
      inventory_count: { findUnique: async () => ({ inventory_count_id: 1n, blind_count: false }) },
      inventory_count_line: {
        findMany: async () => [line(1n, 31n, false), line(2n, 32n, true), line(3n, 33n, false)],
        count: async () => 3,
      },
      inventory_balance: {
        groupBy: async () => [
          { location_id: 70n, item_id: 21n, lot_id: 31n, uom_id: 1n, _sum: { on_hand_qty: new Prisma.Decimal(485) } },
        ],
      },
    } as unknown as PrismaService;

    const result = await new InventoryCountQueryService(prisma).lines(1, {});

    expect(result.items.map((item) => item.systemQty)).toEqual([485, 500, 0]);
  });
});
