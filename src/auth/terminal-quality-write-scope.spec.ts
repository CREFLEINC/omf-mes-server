import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';
import { assertTerminalQualityWriteScope, currentTerminalQualityWorkerId } from './terminal-quality-write-scope';

const terminal: TerminalContext = {
  terminalId: 7n, terminalCode: 'POP-7', terminalTypeCode: 'POP', plantId: 3n, equipmentId: 4n,
};
const request = (inspectionRequestId: number) => ({
  headers: { 'x-worker-no': 'W-23', 'idempotency-key': 'quality-1' },
  body: { inspectionRequestId },
}) as unknown as Request;
const prisma = () => ({
  worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 23n }) },
  inspection_request: { findFirst: jest.fn().mockResolvedValue({ inspection_request_id: 11n }) },
  shipment_request: { findMany: jest.fn().mockResolvedValue([{ shipment_request_id: 31n }]) },
  // 단말 공장의 사업부 — 사업부 없는 공장이면 옛 갈래(이행 공장)만 남는다(피처 012 R-2).
  plant: { findUnique: jest.fn().mockResolvedValue({ business_unit_id: null }) },
}) as unknown as PrismaService;

it('permits an active worker and a PQC request of its process or an OQC request of its plant', async () => {
  const db = prisma();
  const req = request(11);
  await assertTerminalQualityWriteScope(db, req, 'POST /quality/inspection-results', terminal);
  expect(currentTerminalQualityWorkerId(req)).toBe(23n);
  expect(db.shipment_request.findMany).toHaveBeenCalledWith({
    where: { business_unit_id: null, fulfillment_plant_id: 3n }, select: { shipment_request_id: true },
  });
  expect(db.inspection_request.findFirst).toHaveBeenCalledWith({ where: { AND: [
    { inspection_request_id: 11n },
    { OR: [
      { work_order: { production_line: { plant_id: 3n }, routing_operation: { process: {
        terminal_process: { some: { terminal_id: 7n, can_start_work: true } },
      } } } },
      { inspection_type_code: 'OQC', OR: [
        { lot: { plant_id: 3n } },
        { target_type_code: 'SHIPMENT_REQUEST', target_id: { in: [31n] } },
      ] },
    ] },
  ] }, select: { inspection_request_id: true } });
});

it('rejects a request outside the terminal process and wrong terminal type', async () => {
  const db = prisma();
  (db.inspection_request.findFirst as jest.Mock).mockResolvedValueOnce(null);
  await expect(assertTerminalQualityWriteScope(db, request(11), 'POST /quality/inspection-results', terminal))
    .rejects.toHaveProperty('status', 401);
  await expect(assertTerminalQualityWriteScope(db, request(11), 'POST /quality/inspection-results', {
    ...terminal, terminalTypeCode: 'MOBILE',
  })).rejects.toHaveProperty('status', 401);
});

/** P-02-14 자재 불량 등록(장부 P-52) — 자재 불량 원천 · 단말 공장 LOT 만. */
describe('POP material defect and hold', () => {
  const db = (ownedLots: number) => ({
    worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 23n }) },
    lot: { count: jest.fn().mockResolvedValue(ownedLots) },
  }) as unknown as PrismaService;
  const req = (body: Record<string, unknown>) => ({
    headers: { 'x-worker-no': 'W-23', 'idempotency-key': 'quality-2' }, body,
  }) as unknown as Request;

  it('records a MATERIAL defect for a LOT of the terminal plant and attaches the worker', async () => {
    const prisma = db(1);
    const request = req({ sourceCode: 'MATERIAL', lotId: 31 });
    await assertTerminalQualityWriteScope(prisma, request, 'POST /quality/defect-records', terminal);
    expect(currentTerminalQualityWorkerId(request)).toBe(23n);
    expect(prisma.lot.count).toHaveBeenCalledWith({ where: { lot_id: { in: [31n] }, plant_id: 3n } });
  });

  it('rejects other defect sources, missing LOT and LOTs of another plant', async () => {
    await expect(assertTerminalQualityWriteScope(db(1), req({ sourceCode: 'PQC', lotId: 31 }),
      'POST /quality/defect-records', terminal)).rejects.toHaveProperty('status', 401);
    await expect(assertTerminalQualityWriteScope(db(1), req({ sourceCode: 'MATERIAL' }),
      'POST /quality/defect-records', terminal)).rejects.toHaveProperty('status', 401);
    await expect(assertTerminalQualityWriteScope(db(0), req({ sourceCode: 'MATERIAL', lotId: 31 }),
      'POST /quality/defect-records', terminal)).rejects.toHaveProperty('status', 401);
  });

  /* #108 review m1 — W/O·process·source document are filled from the consumption record; POP may not send them. */
  it.each([
    'workOrderId', 'occurrenceProcessId', 'detectionProcessId', 'inspectionResultId', 'productionResultId', 'equipmentId', 'moldId',
  ])('rejects a MATERIAL defect that carries %s', async (name) => {
    const prisma = db(1);
    await expect(assertTerminalQualityWriteScope(prisma, req({ sourceCode: 'MATERIAL', lotId: 31, [name]: 7 }),
      'POST /quality/defect-records', terminal)).rejects.toHaveProperty('status', 401);
    expect(prisma.lot.count).not.toHaveBeenCalled();
  });

  it('holds only when every LOT belongs to the terminal plant', async () => {
    await assertTerminalQualityWriteScope(db(2), req({ lots: [{ lotId: 31 }, { lotId: 32 }] }),
      'POST /quality/lot-holds', terminal);
    await expect(assertTerminalQualityWriteScope(db(1), req({ lots: [{ lotId: 31 }, { lotId: 32 }] }),
      'POST /quality/lot-holds', terminal)).rejects.toHaveProperty('status', 401);
    await expect(assertTerminalQualityWriteScope(db(0), req({ lots: [] }),
      'POST /quality/lot-holds', terminal)).rejects.toHaveProperty('status', 401);
  });
});

/** 창고 PDA 의 보류(사용자 결정 2026-12-25) — 자기 창고에 있는 LOT 전체를 검사 대기로만 막는다. */
describe('창고 PDA 보류', () => {
  const pda: TerminalContext = { terminalId: 8n, terminalCode: 'PDA-8', terminalTypeCode: 'MOBILE', plantId: 3n, equipmentId: null, warehouseId: 9n };
  const db = (stockedLotIds: bigint[]) => ({
    worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 23n }) },
    lot: { count: jest.fn() },
    inventory_balance: { findMany: jest.fn().mockResolvedValue(stockedLotIds.map((lot_id) => ({ lot_id }))) },
  }) as unknown as PrismaService;
  const req = (body: Record<string, unknown>) => ({
    headers: { 'x-worker-no': 'W-23', 'idempotency-key': 'quality-3' }, body,
  }) as unknown as Request;
  const hold = (extra: Record<string, unknown> = {}) => req({ lots: [{ lotId: 31 }, { lotId: 32 }], targetLotStatusCode: 'INSPECTION_PENDING', ...extra });
  const assert = (prisma: PrismaService, request: Request, terminal = pda) =>
    assertTerminalQualityWriteScope(prisma, request, 'POST /quality/lot-holds', terminal);

  it('지정된 창고에 재고가 있는 LOT 을 보류하고 작업자를 남긴다 — 이동 중이라 아직 받지 않은 재고는 세지 않는다', async () => {
    const prisma = db([31n, 32n]);
    const request = hold();
    await assert(prisma, request);
    expect(currentTerminalQualityWorkerId(request)).toBe(23n);
    expect(prisma.inventory_balance.findMany).toHaveBeenCalledWith({
      where: { lot_id: { in: [31n, 32n] }, warehouse_id: 9n, on_hand_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' } },
      distinct: ['lot_id'], select: { lot_id: true },
    });
  });

  it('창고에 없는 LOT 이 하나라도 섞이거나 창고가 지정되지 않은 PDA 면 401 이다', async () => {
    await expect(assert(db([31n]), hold())).rejects.toHaveProperty('status', 401);
    const prisma = db([31n, 32n]);
    await expect(assert(prisma, hold(), { ...pda, warehouseId: null })).rejects.toHaveProperty('status', 401);
    expect(prisma.inventory_balance.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['불량 확정', { targetLotStatusCode: 'DEFECTIVE' }],
    ['일부 수량', { holdQty: 5, uomId: 1 }],
  ])('%s 보류는 품질 담당자의 일이라 받지 않는다', async (_name, extra) => {
    const prisma = db([31n, 32n]);
    await expect(assert(prisma, hold(extra))).rejects.toHaveProperty('status', 401);
    expect(prisma.inventory_balance.findMany).not.toHaveBeenCalled();
  });

  it('등록 취소는 창고가 지정된 PDA 가 단말 공장 LOT 의 보류에만 한다 — 본인 여부는 서비스가 본다', async () => {
    const CANCEL = 'POST /quality/lot-holds/{lotHoldId}:cancel';
    const cancelDb = (found: boolean) => ({
      worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 23n }) },
      lot_hold: { findFirst: jest.fn().mockResolvedValue(found ? { lot_hold_id: 41n } : null) },
    }) as unknown as PrismaService;
    const cancelReq = () => ({ headers: { 'x-worker-no': 'W-23', 'idempotency-key': 'quality-4' }, params: { lotHoldId: '41' } }) as unknown as Request;

    const prisma = cancelDb(true);
    await assertTerminalQualityWriteScope(prisma, cancelReq(), CANCEL, pda);
    expect(prisma.lot_hold.findFirst).toHaveBeenCalledWith({ where: { lot_hold_id: 41n, lot: { plant_id: 3n } }, select: { lot_hold_id: true } });
    await expect(assertTerminalQualityWriteScope(cancelDb(false), cancelReq(), CANCEL, pda)).rejects.toHaveProperty('status', 401);
    await expect(assertTerminalQualityWriteScope(cancelDb(true), cancelReq(), CANCEL, { ...pda, warehouseId: null })).rejects.toHaveProperty('status', 401);
    await expect(assertTerminalQualityWriteScope(cancelDb(true), cancelReq(), CANCEL, terminal)).rejects.toHaveProperty('status', 401);
  });

  it('POP 보류는 창고 조건을 타지 않는다', async () => {
    const prisma = db([]);
    (prisma.lot.count as jest.Mock).mockResolvedValue(2);
    await assert(prisma, hold({ targetLotStatusCode: 'DEFECTIVE' }), terminal);
    expect(prisma.inventory_balance.findMany).not.toHaveBeenCalled();
  });
});
