import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { POSTED_SINCE_COUNT } from '../adjustment/count-line-state';
import {
  InventoryCountQueryService,
  blockedReason,
  inventoryCountLineWhere,
  inventoryCountSummary,
  inventoryCountWhere,
  varianceLineStates,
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

  it('라인 필터는 미실사와 차이를 counted 축으로 각각 좁히고, 차이는 조정이 잡았거나 끝낸 줄을 뺀다(#411 · #451)', () => {
    expect(
      inventoryCountLineWhere(9n, {
        locationId: '17',
        itemId: 27,
        uncountedOnly: true,
        varianceOnly: 'true',
      }, [5n, 6n]),
    ).toEqual({
      inventory_count_id: 9n,
      location_id: 17,
      item_id: 27,
      AND: [
        { counted: false },
        {
          counted: true,
          variance_qty: { not: 0 },
          inventory_count_line_id: { notIn: [5n, 6n] },
        },
      ],
    });
    expect(inventoryCountLineWhere(9n, { varianceOnly: true })).toEqual({
      inventory_count_id: 9n,
      AND: [{ counted: true, variance_qty: { not: 0 } }],
    });
  });

  it('차이만 볼 때 줄 상태를 읽어 잡혔거나 끝난 줄을 빼고 묻는다(#451)', async () => {
    let where: unknown;
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        { inventory_count_line_id: 1n, done: true, held: false },
        { inventory_count_line_id: 2n, done: false, held: true },
        { inventory_count_line_id: 3n, done: false, held: false },
      ]),
      inventory_count: { findUnique: async () => ({ inventory_count_id: 1n, blind_count: true }) },
      inventory_count_line: {
        findMany: async (input: { where: unknown }) => { where = input.where; return []; },
        count: async () => 0,
      },
    } as unknown as PrismaService;

    await new InventoryCountQueryService(prisma).lines(1, { varianceOnly: 'true' });

    expect(where).toEqual({
      inventory_count_id: 1n,
      AND: [{ counted: true, variance_qty: { not: 0 }, inventory_count_line_id: { notIn: [1n, 2n] } }],
    });
  });

  it('차이 줄 상태 — 센 뒤 반영되고 그 수량이 지금 차이와 같아야 끝난 것으로 보고, 등록 상태 전표는 결재와 상관없이 잡는다(#451)', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([]);

    await varianceLineStates({ $queryRaw } as unknown as Prisma.TransactionClient, 19n);

    const [strings, ...values] = $queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    // done 은 등록 · 치환 검사와 같은 조건(POSTED_SINCE_COUNT)을 건다.
    expect(values[0]).toBe(POSTED_SINCE_COUNT);
    expect(POSTED_SINCE_COUNT.sql).toContain("a.status_code = 'POSTED'");
    expect(POSTED_SINCE_COUNT.sql).toContain('a.updated_at >= c.updated_at');
    expect(POSTED_SINCE_COUNT.sql).toContain('SUM(same.adjustment_qty)');
    expect(sql).not.toContain('approval_request');
    expect(sql).toContain('c.variance_qty <> 0');
    expect(values.slice(1)).toEqual([19n]);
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

  it('요약은 전체·계수·차이·조정 끝나지 않은 차이를 따로 세고 한 판정을 쓴다', async () => {
    const calls: unknown[] = [];
    const counts = [5, 4, 2];
    const prisma = {
      $queryRaw: async () => [
        { inventory_count_line_id: 1n, done: true, held: false },
        { inventory_count_line_id: 2n, done: false, held: true },
      ],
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
    expect(calls).toHaveLength(3);
  });

  it.each([
    [[{ done: true, held: false }], null],
    [[{ done: false, held: true }], 'VARIANCE_UNADJUSTED'],
    [[{ done: false, held: false }], 'VARIANCE_UNADJUSTED'],
  ])('다 센 실사의 차이 줄 상태 %j → 마감 사유 %s(#451)', async (states, expected) => {
    const prisma = {
      $queryRaw: async () => states.map((state, index) => ({ inventory_count_line_id: BigInt(index + 1), ...state })),
      inventory_count_line: { count: jest.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(3).mockResolvedValueOnce(1) },
    } as unknown as Prisma.TransactionClient;

    const summary = await inventoryCountSummary(prisma, 19n, 'IN_PROGRESS');

    expect(summary.closeBlockedReasonCode).toBe(expected);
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
      inventory_adjustment_line: { findMany: async () => [] },
    } as unknown as PrismaService;

    const result = await new InventoryCountQueryService(prisma).lines(1, {});

    expect(result.items.map((item) => item.systemQty)).toEqual([485, 500, 0]);
  });

  it('잠김 까닭은 실사 저장이 거절하는 판정과 같다 — 결재 중 · 승인됨만 잠그고 결재 전 · 반려는 null(omf-all-around#451)', async () => {
    const line = (id: bigint) => ({
      inventory_count_line_id: id, inventory_count_id: 1n, line_no: Number(id), location_id: 70n, item_id: 21n,
      lot_id: null, uom_id: 1n, system_qty: new Prisma.Decimal(5), counted_qty: new Prisma.Decimal(4),
      variance_qty: new Prisma.Decimal(-1), variance_reason_code: 'COUNT_ERROR', counted_by: null,
      counted_at: new Date('2026-12-03T00:00:00Z'), counted: true,
      item: { item_code: 'ITEM-21', item_name: '합성' }, lot: null, location: { location_code: 'L-70' },
    });
    // 줄 1 → 전표 11(결재 중), 2 → 12(승인됨), 3 → 13(반려), 4 → 14(결재 안 올림), 5 → 안 담김.
    const held = (countLineId: bigint, adjustmentId: bigint) => ({
      inventory_count_line_id: countLineId, inventory_adjustment_id: adjustmentId,
      inventory_adjustment: { inventory_adjustment_no: `IA-${String(adjustmentId)}` }, item: { item_code: 'ITEM-21' }, lot: null,
    });
    const findHolds = jest.fn().mockResolvedValue([held(1n, 11n), held(2n, 12n), held(3n, 13n), held(4n, 14n)]);
    const prisma = {
      inventory_count: { findUnique: async () => ({ inventory_count_id: 1n, blind_count: false }) },
      inventory_count_line: { findMany: async () => [1n, 2n, 3n, 4n, 5n].map(line), count: async () => 5 },
      inventory_balance: { groupBy: async () => [] },
      inventory_adjustment_line: { findMany: findHolds },
      approval_request: {
        findMany: async () => [
          { target_id: 11n, status_code: 'REJECTED' }, { target_id: 11n, status_code: 'PENDING' },
          { target_id: 12n, status_code: 'APPROVED' },
          { target_id: 13n, status_code: 'REJECTED' },
        ],
      },
    } as unknown as PrismaService;

    const result = await new InventoryCountQueryService(prisma).lines(1, {});

    expect(result.items.map((item) => item.adjustmentLockCode))
      .toEqual(['APPROVAL_PENDING', 'APPROVED_NOT_POSTED', null, null, null]);
    // 등록 상태 전표만 본다 — 반영 · 취소 전표는 줄을 잡지 않는다.
    expect(findHolds.mock.calls[0][0]).toMatchObject({ where: { inventory_adjustment: { status_code: 'REGISTERED' } } });
  });
});
