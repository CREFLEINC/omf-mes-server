import type { Request } from 'express';

import { TerminalContext } from '../../auth/terminal-context';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertTerminalLogisticsScope,
  currentTerminalLogisticsWorkerId,
} from './terminal-logistics-scope';

const mobile: TerminalContext = {
  terminalId: 7n, terminalCode: 'M-7', plantId: 3n, terminalTypeCode: 'MOBILE', equipmentId: null,
};
const pop: TerminalContext = { ...mobile, terminalTypeCode: 'POP' };
const request = (params: Record<string, string> = {}, body: unknown = {}, query: Record<string, unknown> = {}, workerNo = 'W-3') => ({
  params, body, query, header: (key: string) => key === 'X-Worker-No' ? workerNo : undefined,
}) as unknown as Request;
const prisma = (overrides: Record<string, unknown> = {}) => ({
  worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 5n, app_user_id: 9n }) },
  warehouse: { findFirst: jest.fn().mockResolvedValue({ warehouse_id: 4n }) },
  location: { findFirst: jest.fn().mockResolvedValue({ location_id: 6n }) },
  lot: { findFirst: jest.fn().mockResolvedValue({ lot_id: 8n }) },
  goods_issue: { findFirst: jest.fn().mockResolvedValue({ goods_issue_id: 11n }) },
  picking_order: { findFirst: jest.fn().mockResolvedValue({ picking_order_id: 12n }) },
  picking_line: { findFirst: jest.fn().mockResolvedValue({ picking_line_id: 13n }) },
  ...overrides,
}) as unknown as PrismaService;

describe('terminal logistics scope', () => {
  it('피킹 목록은 창고가 지정된 POP 도 읽는다 — 창고 없는 POP 은 막히고 PDA 는 창고가 없어도 읽는다', async () => {
    const key = 'GET /logistics/picking-orders';
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(prisma(), request({}, {}, { statusCode: 'REGISTERED' }), key, terminal);

    await expect(call({ ...pop, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...pop, warehouseId: null })).rejects.toBeDefined();
    await expect(call(pop)).rejects.toBeDefined();
    await expect(call(mobile)).resolves.toBeUndefined();
  });

  it('피킹 상세는 창고 POP 이 자기 창고에서 나가거나 자기 창고로 오는 지시서만 읽는다(P-06-05 · 사용자 결정 2026-12-25 · 2026-12-28)', async () => {
    const key = 'GET /logistics/picking-orders/{pickingOrderId}';
    const own = { ...pop, warehouseId: 4n };
    const read = (order: object | null, toOwn: object | null, terminal: TerminalContext = own) => {
      const db = prisma({
        picking_order: { findFirst: jest.fn().mockResolvedValue(order) }, material_issue_request: { findFirst: jest.fn().mockResolvedValue(toOwn) },
      });
      return { db, done: assertTerminalLogisticsScope(db, request({ pickingOrderId: '12' }), key, terminal) };
    };
    const from = (warehouse_id: bigint, source_document_type_code = 'MATERIAL_ISSUE_REQUEST') => ({ warehouse_id, source_document_type_code, source_document_id: 7n });

    const sending = read(from(4n), null);
    await expect(sending.done).resolves.toBeUndefined();
    expect((sending.db.picking_order.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ picking_order_id: 12n, warehouse: { plant_id: 3n } });
    const receiving = read(from(5n), {});
    await expect(receiving.done).resolves.toBeUndefined();
    expect((receiving.db.material_issue_request.findFirst as jest.Mock).mock.calls[0][0].where)
      .toEqual({ material_issue_request_id: 7n, location: { warehouse_id: 4n } });
    // 자기와 상관없는 지시서 · 다른 공장 지시서는 질의가 비어 막힌다. 출하 피킹의 원천 id 는 출고 요청이 아니다.
    await expect(read(from(5n), null).done).rejects.toBeDefined();
    await expect(read(null, {}).done).rejects.toBeDefined();
    await expect(read(from(5n, 'SHIPMENT_REQUEST'), {}).done).rejects.toBeDefined();
    await expect(read(from(4n), {}, { ...pop, warehouseId: null }).done).rejects.toBeDefined();
    // PDA 는 지금처럼 공장만 본다 — 창고 조건이 없다.
    const pda = prisma();
    await expect(assertTerminalLogisticsScope(pda, request({ pickingOrderId: '12' }), key, { ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    expect((pda.picking_order.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ picking_order_id: 12n, warehouse: { plant_id: 3n } });
  });

  it.each([
    'GET /logistics/warehouse-movements', 'GET /logistics/warehouse-movements/{itemId}', 'GET /logistics/warehouse-movement-documents',
  ])('창고 간 수불 %s 는 창고가 지정된 POP 만 읽는다 — 공장 · 두 창고 조건은 단말 공장의 것이어야 한다', async (key) => {
    const own = { ...pop, warehouseId: 4n };
    const otherPlantWarehouse = () => prisma({ warehouse: { findFirst: jest.fn().mockResolvedValue(null) } });
    const call = (query: Record<string, unknown>, terminal: TerminalContext = own, db = prisma()) =>
      assertTerminalLogisticsScope(db, request({ itemId: '9' }, {}, { dateFrom: '2026-12-01', dateTo: '2026-12-25', ...query }), key, terminal);

    const db = prisma();
    await expect(call({ plantId: '3', materialWarehouseId: '4', productionWarehouseId: '5' }, own, db)).resolves.toBeUndefined();
    expect((db.warehouse.findFirst as jest.Mock).mock.calls.map(([arg]) => arg.where)).toEqual([
      { warehouse_id: 4n, plant_id: 3n }, { warehouse_id: 5n, plant_id: 3n },
    ]);
    await expect(call({ plantId: '4' })).rejects.toBeDefined();
    await expect(call({ plantId: '3', materialWarehouseId: '40' }, own, otherPlantWarehouse())).rejects.toBeDefined();
    await expect(call({ plantId: '3', productionWarehouseId: '50' }, own, otherPlantWarehouse())).rejects.toBeDefined();
    await expect(call({ plantId: '3' }, { ...pop, warehouseId: null })).rejects.toBeDefined();
  });

  it('출고 취소는 단말에 지정된 창고에서 나간 출고만 통과한다 — 다른 창고 · 창고 없는 단말은 막힌다', async () => {
    const key = 'POST /logistics/goods-issues/{goodsIssueId}:cancel';
    const db = () => prisma({ goods_issue: { findFirst: jest.fn().mockResolvedValue({ source_warehouse_id: 4n }) } });
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(db(), request({ goodsIssueId: '11' }, { cancelReason: '잘못 확정' }), key, terminal);

    await expect(call({ ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...mobile, warehouseId: 5n })).rejects.toMatchObject({ response: { errors: [{ message: '지금 작업 창고에서 나간 출고만 취소할 수 있습니다.' }] } });
    await expect(call({ ...mobile, warehouseId: null })).rejects.toBeDefined();
    await expect(call(mobile)).rejects.toBeDefined();
  });

  it('스캔 확정은 단말에 지정된 창고에서 나갈 출고만 통과한다 — 다른 창고 · 창고 없는 단말은 막힌다', async () => {
    const key = 'POST /logistics/goods-issues/{goodsIssueId}:scan-post';
    const db = () => prisma({ goods_issue: { findFirst: jest.fn().mockResolvedValue({ source_warehouse_id: 4n }) } });
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(db(), request({ goodsIssueId: '11' }, { versionNo: 1, lotIds: [7] }), key, terminal);

    await expect(call({ ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...mobile, warehouseId: 5n })).rejects.toMatchObject({ response: { errors: [{ message: '지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.' }] } });
    await expect(call({ ...mobile, warehouseId: null })).rejects.toBeDefined();
  });

  it('출고 등록과 대차 출고는 창고 POP 이면 자기 창고 것만, PDA 는 자기 공장 것까지 통과한다', async () => {
    const db = () => prisma({
      picking_order: { findFirst: jest.fn().mockResolvedValue({ picking_order_id: 12n }), count: jest.fn().mockResolvedValue(1) },
      picking_cart: { count: jest.fn().mockResolvedValue(0) },
    });
    const issue = 'POST /logistics/goods-issues';
    const carts = 'POST /logistics/picking-carts:issue';
    const body = { sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: 12, sourceWarehouseId: 4, pickingCartIds: [21] };
    const call = (key: string, terminal: TerminalContext, on = db()) => assertTerminalLogisticsScope(on, request({}, body), key, terminal);

    for (const key of [issue, carts]) {
      await expect(call(key, { ...pop, warehouseId: null })).rejects.toMatchObject({ response: { errors: [{ message: '지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.' }] } });
      await expect(call(key, { ...mobile, warehouseId: null })).resolves.toBeUndefined();
    }
    const own = db();
    await call(issue, { ...pop, warehouseId: 4n }, own);
    await call(carts, { ...pop, warehouseId: 4n }, own);
    expect(own.picking_order.count).toHaveBeenCalledWith({ where: { picking_order_id: 12n, warehouse_id: 4n, warehouse: { plant_id: 3n, warehouse_id: 4n } } });
    expect(own.picking_cart.count).toHaveBeenCalledWith({ where: { picking_cart_id: { in: [21n] }, picking_order: { warehouse: { NOT: { plant_id: 3n, warehouse_id: 4n } } } } });
  });

  it('rejects another plant goods issue before detail is returned', async () => {
    const db = prisma({ goods_issue: { findFirst: jest.fn().mockResolvedValue(null) } });
    await expect(assertTerminalLogisticsScope(db, request({ goodsIssueId: '11' }), 'GET /logistics/goods-issues/{goodsIssueId}', pop)).rejects.toBeDefined();
    expect(db.goods_issue.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { goods_issue_id: 11n, warehouse: { plant_id: 3n } },
    }));
  });

  it('requires an active same-plant worker for writes and attaches the worker', async () => {
    const body = { sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: 12, sourceWarehouseId: 4, lines: [{ lotId: 8, sourceLocationId: 6 }] };
    const missing = prisma({ worker: { findFirst: jest.fn().mockResolvedValue(null) } });
    await expect(assertTerminalLogisticsScope(missing, request({}, body), 'POST /logistics/goods-issues', mobile)).rejects.toBeDefined();
    const req = request({}, body);
    await assertTerminalLogisticsScope(prisma(), req, 'POST /logistics/goods-issues', mobile);
    expect(currentTerminalLogisticsWorkerId(req)).toBe(5n);
  });

  it('연결 계정이 없는 활성 작업자도 허용하고 재생재 공장은 본문의 창고로 판정한다', async () => {
    const db = prisma({ worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 28n, app_user_id: null }) } });
    const req = request({}, { itemId: 10, quantity: 1, warehouseId: 4, locationId: 6 });
    await assertTerminalLogisticsScope(db, req, 'POST /logistics/recycle-entries', mobile);
    expect(currentTerminalLogisticsWorkerId(req)).toBe(28n);
    expect(db.warehouse.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { warehouse_id: 4n, plant_id: 3n },
    }));
    expect(db.worker.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { worker_no: 'W-3', plant_id: 3n, is_active: true },
    }));
  });

  // 모바일 「라벨 미부착 일괄 입하」가 부른다(장부 P-117) — 입하 등록과 같은 범위다.
  it('줄마다 입하 한 건은 본문 공장이 단말 공장이어야 하고 작업자를 심는다', async () => {
    const key = 'POST /logistics/inbound-receipts:per-line';
    const req = request({}, { plantId: 3, lines: [{ receivedQty: 1 }] });
    await assertTerminalLogisticsScope(prisma(), req, key, mobile);
    expect(currentTerminalLogisticsWorkerId(req)).toBe(5n);
    await expect(assertTerminalLogisticsScope(prisma(), request({}, { plantId: 4, lines: [] }), key, mobile)).rejects.toBeDefined();
  });

  it('checks nested line locations and lots before a write', async () => {
    const db = prisma({ location: { findFirst: jest.fn().mockResolvedValue(null) } });
    const body = { sourceDocumentTypeCode: 'PICKING_ORDER', sourceDocumentId: 12, sourceWarehouseId: 4, lines: [{ lotId: 8, sourceLocationId: 99 }] };
    await expect(assertTerminalLogisticsScope(db, request({}, body), 'POST /logistics/goods-issues', mobile)).rejects.toBeDefined();
    expect(db.location.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { location_id: 99n, warehouse: { plant_id: 3n } },
    }));
  });

  it('US2-2·FR-010 product picking needs the path line in the terminal scope (line warehouse plant, legacy line = request plant)', async () => {
    const db = prisma({ shipment_request_line: { findFirst: jest.fn().mockResolvedValue(null) } });
    await expect(assertTerminalLogisticsScope(
      db,
      request({ shipmentRequestId: '21', shipmentRequestLineId: '22' }, { lotId: 8 }),
      'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick',
      mobile,
    )).rejects.toBeDefined();
    expect(db.shipment_request_line.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ shipment_request_line_id: 22n, shipment_request_id: 21n }, { OR: [
        { warehouse: { plant_id: 3n } },
        { warehouse_id: null, shipment_request: { fulfillment_plant_id: 3n } },
      ] }] },
    }));
  });

  it('takes the goods issue list from both POP and mobile and still pins a queried plant', async () => {
    // P-01-02 는 출고번호로 전표를 찾아 들어간다(U3) — 라인 QR 은 `goodsIssueLineId` 축으로 푼다.
    for (const terminal of [pop, mobile]) {
      await assertTerminalLogisticsScope(prisma(), request({}, {}, { q: 'GI-20260916-0001' }), 'GET /logistics/goods-issues', terminal);
      await assertTerminalLogisticsScope(prisma(), request({}, {}, { goodsIssueLineId: '17' }), 'GET /logistics/goods-issues', terminal);
      await expect(assertTerminalLogisticsScope(prisma(), request({}, {}, { plantId: '4' }), 'GET /logistics/goods-issues', terminal)).rejects.toBeDefined();
    }
  });

  it('requires a picking line to belong to the order in the path', async () => {
    const db = prisma({ picking_line: { findFirst: jest.fn().mockResolvedValue(null) } });
    await expect(assertTerminalLogisticsScope(db, request({ pickingOrderId: '12', pickingLineId: '13' }), 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick', mobile)).rejects.toBeDefined();
    expect(db.picking_line.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { picking_line_id: 13n, picking_order_id: 12n },
    }));
  });
});
