import type { Request } from 'express';

import { ContractException } from '../common/errors';
import { inventoryWriteActorOf } from '../inventory/inventory-write-actor';
import type { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';
import {
  assertTerminalInventoryScope,
  currentTerminalInventoryScope,
  TERMINAL_INVENTORY_OPERATIONS,
} from './terminal-inventory-scope';

describe('TERMINAL_INVENTORY_OPERATIONS', () => {
  it('allows only the reviewed mobile inventory routes and never blanket write access', () => {
    expect(Object.keys(TERMINAL_INVENTORY_OPERATIONS)).toEqual([
      'GET /inventory/balances',
      'GET /inventory/material-stocks',
      'GET /inventory/transaction-lines',
      'GET /inventory/location-stocks',
      'GET /inventory/location-stock-zones',
      'GET /inventory/counts',
      'GET /inventory/counts/{inventoryCountId}',
      'GET /inventory/counts/{inventoryCountId}/lines',
      'PUT /inventory/counts/{inventoryCountId}/lines',
      'POST /inventory/adjustments',
    ]);
    expect(TERMINAL_INVENTORY_OPERATIONS['POST /inventory/counts']).toBeUndefined();
    expect(TERMINAL_INVENTORY_OPERATIONS['POST /inventory/adjustments/{inventoryAdjustmentId}:post']).toBeUndefined();
    // 재고 잔액은 창고 POP 의 재고 조회 화면(P-06-02)도 읽는다(사용자 결정 2026-12-02).
    expect(TERMINAL_INVENTORY_OPERATIONS['GET /inventory/balances']).toEqual(['POP', 'MOBILE']);
  });
});

describe('재고 잔액 조회 — 창고 POP 단말(P-06-02 · 사용자 결정 2026-12-02)', () => {
  const pop = (warehouseId: bigint | null): TerminalContext => ({
    terminalId: 21n, terminalCode: 'POP-WH', plantId: 1n, terminalTypeCode: 'POP', equipmentId: null, warehouseId,
  });
  const request = (query: Record<string, string>) => ({ params: {}, query, body: {}, header: () => undefined }) as unknown as Request;
  /** 창고 5·6, 위치 50, LOT 500 만 단말 공장(1)의 것이다. */
  const prisma = () => ({
    warehouse: { findFirst: jest.fn(async ({ where }: { where: { warehouse_id: bigint; plant_id: bigint } }) => ([5n, 6n].includes(where.warehouse_id) && where.plant_id === 1n ? { warehouse_id: where.warehouse_id } : null)) },
    location: { findFirst: jest.fn(async ({ where }: { where: { location_id: bigint } }) => (where.location_id === 50n ? { location_id: 50n } : null)) },
    lot: { findFirst: jest.fn(async ({ where }: { where: { lot_id: bigint } }) => (where.lot_id === 500n ? { lot_id: 500n } : null)) },
  }) as unknown as PrismaService;
  const read = (terminal: TerminalContext, query: Record<string, string>) => {
    const req = request(query);
    return assertTerminalInventoryScope(prisma(), req, 'GET /inventory/balances', terminal).then(() => currentTerminalInventoryScope(req));
  };

  it('POP 단말이 재고 잔액을 읽는다 — 단말 창고가 아닌 같은 공장의 창고도 되고, 공장 범위가 붙는다', async () => {
    await expect(read(pop(5n), { warehouseId: '5' })).resolves.toMatchObject({ plantId: 1n, terminalTypeCode: 'POP' });
    await expect(read(pop(5n), { warehouseId: '6', locationId: '50', lotId: '500' })).resolves.toMatchObject({ plantId: 1n });
  });

  it('창고 없는 POP, 다른 공장의 창고·위치·LOT 은 401 이다', async () => {
    for (const [terminal, query] of [
      [pop(null), { warehouseId: '5' }],
      [{ ...pop(5n), warehouseId: undefined }, { warehouseId: '5' }],
      [pop(5n), { warehouseId: '9' }],
      [pop(5n), { warehouseId: '5', locationId: '99' }],
      [pop(5n), { lotId: '999' }],
    ] as const) {
      await expect(read(terminal, query)).rejects.toBeInstanceOf(ContractException);
    }
  });

  it('PDA 는 지금처럼 창고가 지정되지 않아도 읽는다', async () => {
    const mobile: TerminalContext = { terminalId: 11n, terminalCode: 'M-1', plantId: 1n, terminalTypeCode: 'MOBILE', equipmentId: null, warehouseId: null };
    await expect(read(mobile, { warehouseId: '5' })).resolves.toMatchObject({ plantId: 1n, terminalTypeCode: 'MOBILE' });
  });
});

describe('자재별 재고 목록 — 창고 POP 단말(omf-mes-client#2758 · 사용자 결정 2026-12-25)', () => {
  const pop = (warehouseId: bigint | null): TerminalContext => ({
    terminalId: 21n, terminalCode: 'POP-WH', plantId: 1n, terminalTypeCode: 'POP', equipmentId: null, warehouseId,
  });
  /** 창고 5·6 만 단말 공장(1)의 것이다. */
  const prisma = () => ({
    warehouse: { findFirst: jest.fn(async ({ where }: { where: { warehouse_id: bigint; plant_id: bigint } }) => ([5n, 6n].includes(where.warehouse_id) && where.plant_id === 1n ? { warehouse_id: where.warehouse_id } : null)) },
  }) as unknown as PrismaService;
  const read = (terminal: TerminalContext, query: Record<string, string>) => {
    const req = { params: {}, query, body: {}, header: () => undefined } as unknown as Request;
    return assertTerminalInventoryScope(prisma(), req, 'GET /inventory/material-stocks', terminal).then(() => currentTerminalInventoryScope(req));
  };

  it('창고 POP 이 읽는다 — 창고를 안 줘도, 같은 공장의 다른 창고를 줘도 되고 단말 공장이 붙는다', async () => {
    await expect(read(pop(5n), { plantId: '1' })).resolves.toMatchObject({ plantId: 1n, terminalTypeCode: 'POP' });
    // 보낸 공장이 달라도 붙는 범위는 단말 공장이다 — 서비스가 이 값으로 거른다.
    await expect(read(pop(5n), { plantId: '2', warehouseId: '6' })).resolves.toMatchObject({ plantId: 1n });
  });

  it('창고 없는 POP · 다른 공장의 창고 · PDA 는 401 이다', async () => {
    const mobile: TerminalContext = { ...pop(5n), terminalTypeCode: 'MOBILE' };
    for (const [terminal, query] of [
      [pop(null), { plantId: '1' }],
      [{ ...pop(5n), warehouseId: undefined }, { plantId: '1' }],
      [pop(5n), { plantId: '1', warehouseId: '9' }],
      [mobile, { plantId: '1' }],
    ] as const) {
      await expect(read(terminal, query)).rejects.toBeInstanceOf(ContractException);
    }
  });
});

describe('수불 줄 목록 — 창고 POP 단말(재고 조회 화면 개선 · 사용자 승인 2026-12-26)', () => {
  const pop = (warehouseId: bigint | null): TerminalContext => ({
    terminalId: 21n, terminalCode: 'POP-WH', plantId: 1n, terminalTypeCode: 'POP', equipmentId: null, warehouseId,
  });
  /** 창고 5, 위치 50, LOT 500 만 단말 공장(1)의 것이다. */
  const prisma = () => ({
    warehouse: { findFirst: jest.fn(async ({ where }: { where: { warehouse_id: bigint } }) => (where.warehouse_id === 5n ? { warehouse_id: 5n } : null)) },
    location: { findFirst: jest.fn(async ({ where }: { where: { location_id: bigint } }) => (where.location_id === 50n ? { location_id: 50n } : null)) },
    lot: { findFirst: jest.fn(async ({ where }: { where: { lot_id: bigint } }) => (where.lot_id === 500n ? { lot_id: 500n } : null)) },
  }) as unknown as PrismaService;
  const read = (terminal: TerminalContext, query: Record<string, string>) => {
    const req = { params: {}, query, body: {}, header: () => undefined } as unknown as Request;
    return assertTerminalInventoryScope(prisma(), req, 'GET /inventory/transaction-lines', terminal).then(() => currentTerminalInventoryScope(req));
  };

  it('창고 POP 이 읽는다 — 품목만 줘도 되고 단말 공장이 붙는다', async () => {
    await expect(read(pop(5n), { itemId: '7' })).resolves.toMatchObject({ plantId: 1n, terminalTypeCode: 'POP' });
    await expect(read(pop(5n), { lotId: '500', warehouseId: '5', locationId: '50' })).resolves.toMatchObject({ plantId: 1n });
  });

  it('창고 없는 POP · 다른 공장의 창고 · 위치 · LOT · PDA 는 401 이다', async () => {
    const mobile: TerminalContext = { ...pop(5n), terminalTypeCode: 'MOBILE' };
    for (const [terminal, query] of [
      [pop(null), { itemId: '7' }],
      [pop(5n), { itemId: '7', warehouseId: '9' }],
      [pop(5n), { itemId: '7', locationId: '99' }],
      [pop(5n), { lotId: '999' }],
      [mobile, { itemId: '7' }],
    ] as const) {
      await expect(read(terminal, query)).rejects.toBeInstanceOf(ContractException);
    }
  });
});

describe('assertTerminalInventoryScope', () => {
  const terminal: TerminalContext = {
    terminalId: 11n, terminalCode: 'M-FR005', plantId: 1n, terminalTypeCode: 'MOBILE', equipmentId: null,
  };
  const request = (params: Record<string, string>, body: unknown = {}) => ({
    params, query: {}, body, header: (name: string) => name === 'X-Worker-No' ? '900028'
      : name === 'Idempotency-Key' ? 'inventory-test-key' : undefined,
  }) as unknown as Request;

  const COUNT_WRITE = 'PUT /inventory/counts/{inventoryCountId}/lines';
  const countBody = { locationId: 5, lines: [] };

  it('allows a plant-owned count and attaches a concrete scope for the controller', async () => {
    const prisma = { inventory_count: { findFirst: jest.fn().mockResolvedValue({ inventory_count_id: 7n }) } } as unknown as PrismaService;
    const req = request({ inventoryCountId: '7' });
    await expect(assertTerminalInventoryScope(prisma, req, 'GET /inventory/counts/{inventoryCountId}/lines', terminal)).resolves.toBeUndefined();
    expect(currentTerminalInventoryScope(req)).toMatchObject({ plantId: 1n, terminalId: 11n });
    expect((prisma.inventory_count.findFirst as jest.Mock).mock.calls[0][0].where).toMatchObject({ inventory_count_id: 7n });
  });

  it('requires both a plant-owned count and active worker for a terminal count write', async () => {
    const prisma = {
      inventory_count: { findFirst: jest.fn().mockResolvedValue({ inventory_count_id: 7n }) },
      location: { count: jest.fn().mockResolvedValue(1) },
      worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 3n }) },
    } as unknown as PrismaService;
    const req = request({ inventoryCountId: '7' }, countBody);
    await expect(assertTerminalInventoryScope(prisma, req, COUNT_WRITE, terminal)).resolves.toBeUndefined();
    expect((prisma.worker.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ worker_no: '900028', plant_id: 1n, is_active: true });
    expect(inventoryWriteActorOf(req, COUNT_WRITE)).toEqual({
      workerId: 3n,
      terminalAudit: { workerId: 3n, workerNo: '900028', terminalId: 11n,
        plantId: 1n, correlationId: 'inventory-test-key',
        operationKey: COUNT_WRITE },
    });
  });

  it('rejects a worker missing from the terminal plant before attaching an actor', async () => {
    const prisma = {
      inventory_count: { findFirst: jest.fn().mockResolvedValue({ inventory_count_id: 7n }) },
      location: { count: jest.fn().mockResolvedValue(1) },
      worker: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const req = request({ inventoryCountId: '7' }, countBody);
    await expect(assertTerminalInventoryScope(prisma, req, COUNT_WRITE, terminal)).rejects.toBeInstanceOf(ContractException);
    expect(currentTerminalInventoryScope(req)).toBeUndefined();
  });

  describe('실사 줄 저장 — 줄이 수천 개인 위치(omf-mes-client#2815)', () => {
    /** 위치 5, LOT 500·501 만 단말 공장(1)의 것이다. */
    const owned = (mine: bigint[]) => jest.fn(async ({ where }: { where: Record<string, { in: bigint[] }> }) =>
      Object.values(where)[0].in.filter((id) => mine.includes(id)).length);
    const prisma = () => ({
      inventory_count: { findFirst: jest.fn().mockResolvedValue({ inventory_count_id: 7n }) },
      location: { count: owned([5n]) },
      lot: { count: owned([500n, 501n]) },
      worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 3n }) },
    });
    const write = (store: ReturnType<typeof prisma>, lines: unknown[]) =>
      assertTerminalInventoryScope(store as unknown as PrismaService, request({ inventoryCountId: '7' }, { locationId: 5, lines }), COUNT_WRITE, terminal);

    it('위치 · LOT 을 줄 수와 상관없이 한 번씩만 묻는다 — LOT 없는 줄은 LOT 을 묻지 않는다', async () => {
      const store = prisma();
      const lines = Array.from({ length: 2000 }, (_, index) => ({ locationId: 5, lotId: index % 2 === 0 ? 500 : 501 }));
      await expect(write(store, [...lines, { locationId: 5, lotId: null }, { locationId: 5 }])).resolves.toBeUndefined();
      expect(store.location.count).toHaveBeenCalledTimes(1);
      expect(store.lot.count).toHaveBeenCalledTimes(1);
    });

    it('남의 공장 LOT · 위치가 한 줄이라도 섞이거나 값 모양이 틀리면 401 이다', async () => {
      for (const bad of [{ locationId: 5, lotId: 999 }, { locationId: 9, lotId: 500 }, { lotId: 500 }, { locationId: 5, lotId: 'abc' }]) {
        await expect(write(prisma(), [{ locationId: 5, lotId: 500 }, bad])).rejects.toBeInstanceOf(ContractException);
      }
    });
  });

  it('rejects a count outside the terminal plant', async () => {
    const prisma = { inventory_count: { findFirst: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    await expect(assertTerminalInventoryScope(prisma, request({ inventoryCountId: '9' }), 'GET /inventory/counts/{inventoryCountId}/lines', terminal)).rejects.toBeInstanceOf(ContractException);
  });

  it('실사 상세는 단말 공장의 실사만 읽는다(omf-mes-client#2815)', async () => {
    const DETAIL = 'GET /inventory/counts/{inventoryCountId}';
    /** 실사 7 만 단말 공장(1)의 것이다. */
    const findFirst = jest.fn(async ({ where }: { where: { inventory_count_id: bigint; warehouse: { plant_id: bigint } } }) =>
      (where.inventory_count_id === 7n && where.warehouse.plant_id === 1n ? { inventory_count_id: 7n } : null));
    const prisma = { inventory_count: { findFirst } } as unknown as PrismaService;
    await expect(assertTerminalInventoryScope(prisma, request({ inventoryCountId: '7' }), DETAIL, terminal)).resolves.toBeUndefined();
    await expect(assertTerminalInventoryScope(prisma, request({ inventoryCountId: '9' }), DETAIL, terminal)).rejects.toBeInstanceOf(ContractException);
  });
});
