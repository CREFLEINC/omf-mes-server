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
      'GET /inventory/counts',
      'GET /inventory/counts/{inventoryCountId}/lines',
      'PUT /inventory/counts/{inventoryCountId}/lines',
      'POST /inventory/adjustments',
      'GET /inventory/adjusted-lot-labels',
      'POST /inventory/adjusted-lot-labels/{lotId}:issue',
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

describe('수량 변경 라벨 — 창고가 지정된 POP 단말만(P-06-04 · omf-all-around#408)', () => {
  const pop = (warehouseId: bigint | null): TerminalContext => ({
    terminalId: 21n, terminalCode: 'POP-WH', plantId: 1n, terminalTypeCode: 'POP', equipmentId: null, warehouseId,
  });
  /** LOT 500 · 작업자 901545 만 단말 공장(1)의 것이다. */
  const prisma = () => ({
    lot: { findFirst: jest.fn(async ({ where }: { where: { lot_id: bigint } }) => (where.lot_id === 500n ? { lot_id: 500n } : null)) },
    worker: { findFirst: jest.fn(async ({ where }: { where: { worker_no: string } }) => (where.worker_no === '901545' ? { worker_id: 7n } : null)) },
  }) as unknown as PrismaService;
  const request = (params: Record<string, string>, workerNo?: string) =>
    ({ params, query: {}, body: {}, header: (name: string) => (name === 'X-Worker-No' ? workerNo : undefined) }) as unknown as Request;
  const LIST = 'GET /inventory/adjusted-lot-labels';
  const ISSUE = 'POST /inventory/adjusted-lot-labels/{lotId}:issue';

  it('창고가 지정된 POP 은 목록을 읽고, 자기 공장 LOT 을 작업자와 함께 발행한다', async () => {
    await expect(assertTerminalInventoryScope(prisma(), request({}), LIST, pop(5n))).resolves.toBeUndefined();
    const req = request({ lotId: '500' }, '901545');
    await assertTerminalInventoryScope(prisma(), req, ISSUE, pop(5n));
    expect(currentTerminalInventoryScope(req)).toMatchObject({ plantId: 1n, workerId: 7n });
  });

  it('창고 없는 POP · PDA · 다른 공장 LOT · 없는 작업자는 401 이다', async () => {
    const mobile: TerminalContext = { ...pop(5n), terminalTypeCode: 'MOBILE' };
    await expect(assertTerminalInventoryScope(prisma(), request({}), LIST, pop(null))).rejects.toBeInstanceOf(ContractException);
    await expect(assertTerminalInventoryScope(prisma(), request({}), LIST, mobile)).rejects.toBeInstanceOf(ContractException);
    await expect(assertTerminalInventoryScope(prisma(), request({ lotId: '500' }, '901545'), ISSUE, pop(null))).rejects.toBeInstanceOf(ContractException);
    await expect(assertTerminalInventoryScope(prisma(), request({ lotId: '999' }, '901545'), ISSUE, pop(5n))).rejects.toBeInstanceOf(ContractException);
    await expect(assertTerminalInventoryScope(prisma(), request({ lotId: '500' }, '000000'), ISSUE, pop(5n))).rejects.toBeInstanceOf(ContractException);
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
      location: { findFirst: jest.fn().mockResolvedValue({ location_id: 5n }) },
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
      location: { findFirst: jest.fn().mockResolvedValue({ location_id: 5n }) },
      worker: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const req = request({ inventoryCountId: '7' }, countBody);
    await expect(assertTerminalInventoryScope(prisma, req, COUNT_WRITE, terminal)).rejects.toBeInstanceOf(ContractException);
    expect(currentTerminalInventoryScope(req)).toBeUndefined();
  });

  it('rejects a count outside the terminal plant', async () => {
    const prisma = { inventory_count: { findFirst: jest.fn().mockResolvedValue(null) } } as unknown as PrismaService;
    await expect(assertTerminalInventoryScope(prisma, request({ inventoryCountId: '9' }), 'GET /inventory/counts/{inventoryCountId}/lines', terminal)).rejects.toBeInstanceOf(ContractException);
  });
});
