import type { Request } from 'express';

import { PrismaService } from '../prisma/prisma.service';
import { TerminalContext } from './terminal-context';
import {
  TERMINAL_LOGISTICS_OPERATIONS,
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
  it('enumerates the client logistics surface and denies an unlisted operation or channel', async () => {
    // 적치 규칙 조회 2건을 뺐다(사용자 결정 2026-10-29): 43 → 41.
    // 줄마다 입하 한 건(장부 P-117)을 별칭 대신 제 이름으로 더했다: 41 → 42.
    // 입하 LOT 조회 2·받기·해제·공급사 LOT(피처 005)을 더했다: 42 → 47.
    // 입하 마감·마감 취소(피처 005 S5)를 더했다: 47 → 49.
    // 적치 대기 LOT 목록·확인·위치 판정(피처 009 S3)을 더했다: 49 → 52. 적치·임시 적치(S4): 52 → 54.
    // LOT 통째 피킹(피처 010 S2)을 더했다: 54 → 55.
    // OQC 불합격 LOT 교체·출하 관리 코드 2건(피처 010 S4): 55 → 57.
    // 지시서 코드 해석·출하 완료 2건(피처 010 S5): 57 → 59.
    // POP 지시서 상세(P-04-06 머리 · 피처 010 검증 1회차): 59 → 60.
    // PDA 적치 기록(피처 011 · omf-all-around#325)을 더했다: 60 → 61.
    // 생산 LOT 분리 스캔 조회·분리·목록(피처 013 · omf-all-around#303): 61 → 64.
    // PDA 분리 확인(피처 013 S3): 64 → 65.
    // 생산창고 출고 LOT 집기·집기 취소(피처 021 · omf-all-around#374): 65 → 67.
    // 출하 단위 6건을 뺐다(포장·출하 단위 폐지 · 사용자 결정 2026-12-03): 69 → 63.
    // 배분 목록·배분 포장을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 63 → 61.
    // PDA 출하 피킹 빼기(omf-all-around#403): 61 → 62.
    // PDA 같은 창고 안 위치 이동(M-01-10 · 사용자 결정 2026-12-09): 62 → 63.
    // PDA 피킹 소포장 빼기 `:unpick-lots`(사용자 결정 2026-12-21): 63 → 64.
    // PDA 자재 피킹 출고 결재 없는 취소(사용자 결정 2026-12-25): 64 → 65.
    // 창고 POP 의 창고 간 수불 조회 3건(사용자 결정 2026-12-25): 65 → 68.
    // 생산 창고 PDA 자재 요청 등록(사용자 결정 2026-12-25): 68 → 69. 요청 목록 · 보낼 수 있는 양: 69 → 71. 요청 취소: 71 → 72. 수령 취소: 72 → 73.
    // PDA 입하의 발주 품목 조회(사용자 결정 2026-12-25): 73 → 74.
    // 반품 · 폐기 출고 스캔 확정(사용자 결정 2026-12-25): 74 → 75.
    // 받기 전 재고 이동 반출 취소(사용자 결정 2026-12-25): 75 → 76.
    // 품목 단위 피킹(사용자 결정 2026-12-26): 76 → 77.
    expect(Object.keys(TERMINAL_LOGISTICS_OPERATIONS)).toHaveLength(77);
    // ⛔ 쓰기는 `DELETE` 도 센다. 작업자 사번을 요구하는 집합이 곧 이 집합이라, 동사 목록이
    //    어긋나면 그 자리가 401 로 막힌다.
    expect(Object.keys(TERMINAL_LOGISTICS_OPERATIONS).filter(
      (key) => key.startsWith('POST ') || key.startsWith('PUT ') || key.startsWith('DELETE '),
    )).toHaveLength(39); // 위치 이동(M-01-10): 30 → 31. 소포장 빼기(사용자 결정 2026-12-21): 31 → 32. 출고 취소(2026-12-25): 32 → 33. 자재 요청 등록(2026-12-25): 33 → 34. 자재 요청 취소(2026-12-25): 34 → 35. 수령 취소(2026-12-25): 35 → 36. 스캔 확정(2026-12-25): 36 → 37. 재고 이동 반출 취소(2026-12-25): 37 → 38. 품목 단위 피킹(2026-12-26): 38 → 39.
    await expect(assertTerminalLogisticsScope(prisma(), request(), 'POST /logistics/shipments', mobile)).rejects.toBeDefined();
    await expect(assertTerminalLogisticsScope(prisma(), request(), 'POST /logistics/goods-issues', pop)).rejects.toBeDefined();
  });

  it('피킹 목록은 창고가 지정된 POP 도 읽는다 — 창고 없는 POP 은 막히고 PDA 는 창고가 없어도 읽는다', async () => {
    const key = 'GET /logistics/picking-orders';
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(prisma(), request({}, {}, { statusCode: 'REGISTERED' }), key, terminal);

    await expect(call({ ...pop, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...pop, warehouseId: null })).rejects.toBeDefined();
    await expect(call(pop)).rejects.toBeDefined();
    await expect(call(mobile)).resolves.toBeUndefined();
  });

  it('피킹 상세는 창고 POP 이 자기 창고에서 나가는 지시서만 읽는다 — 집기 · 완료는 POP 에 열지 않았다(P-06-05 · 사용자 결정 2026-12-25)', async () => {
    const key = 'GET /logistics/picking-orders/{pickingOrderId}';
    const own = { ...pop, warehouseId: 4n };
    const db = prisma();
    await expect(assertTerminalLogisticsScope(db, request({ pickingOrderId: '12' }), key, own)).resolves.toBeUndefined();
    expect((db.picking_order.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ picking_order_id: 12n, warehouse_id: 4n, warehouse: { plant_id: 3n } });
    // 다른 창고 · 다른 공장 지시서는 질의가 비어 막힌다.
    const none = prisma({ picking_order: { findFirst: jest.fn().mockResolvedValue(null) } });
    await expect(assertTerminalLogisticsScope(none, request({ pickingOrderId: '12' }), key, own)).rejects.toBeDefined();
    await expect(assertTerminalLogisticsScope(prisma(), request({ pickingOrderId: '12' }), key, { ...pop, warehouseId: null })).rejects.toBeDefined();
    await expect(assertTerminalLogisticsScope(prisma(), request({ pickingOrderId: '12' }), key, pop)).rejects.toBeDefined();
    // PDA 는 지금처럼 공장만 본다 — 창고 조건이 없다.
    const pda = prisma();
    await expect(assertTerminalLogisticsScope(pda, request({ pickingOrderId: '12' }), key, { ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    expect((pda.picking_order.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ picking_order_id: 12n, warehouse: { plant_id: 3n } });
    for (const write of ['POST /logistics/picking-orders/{pickingOrderId}:complete', 'GET /logistics/picking-orders/{pickingOrderId}/completion-preview']) {
      await expect(assertTerminalLogisticsScope(prisma(), request({ pickingOrderId: '12' }), write, own)).rejects.toBeDefined();
    }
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
    await expect(call({ plantId: '3' }, { ...mobile, warehouseId: 4n })).rejects.toBeDefined();
  });

  it('출고 취소는 단말에 지정된 창고에서 나간 출고만 통과한다 — 다른 창고 · 창고 없는 단말 · POP 은 막힌다', async () => {
    const key = 'POST /logistics/goods-issues/{goodsIssueId}:cancel';
    const db = () => prisma({ goods_issue: { findFirst: jest.fn().mockResolvedValue({ source_warehouse_id: 4n }) } });
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(db(), request({ goodsIssueId: '11' }, { cancelReason: '잘못 확정' }), key, terminal);

    await expect(call({ ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...mobile, warehouseId: 5n })).rejects.toMatchObject({ response: { errors: [{ message: '지금 작업 창고에서 나간 출고만 취소할 수 있습니다.' }] } });
    await expect(call({ ...mobile, warehouseId: null })).rejects.toBeDefined();
    await expect(call(mobile)).rejects.toBeDefined();
    await expect(call({ ...pop, warehouseId: 4n })).rejects.toBeDefined();
  });

  it('스캔 확정은 단말에 지정된 창고에서 나갈 출고만 통과한다 — 다른 창고 · 창고 없는 단말 · POP 은 막힌다', async () => {
    const key = 'POST /logistics/goods-issues/{goodsIssueId}:scan-post';
    const db = () => prisma({ goods_issue: { findFirst: jest.fn().mockResolvedValue({ source_warehouse_id: 4n }) } });
    const call = (terminal: TerminalContext) => assertTerminalLogisticsScope(db(), request({ goodsIssueId: '11' }, { versionNo: 1, lotIds: [7] }), key, terminal);

    await expect(call({ ...mobile, warehouseId: 4n })).resolves.toBeUndefined();
    await expect(call({ ...mobile, warehouseId: 5n })).rejects.toMatchObject({ response: { errors: [{ message: '지금 작업 창고에서 나갈 출고만 내보낼 수 있습니다.' }] } });
    await expect(call({ ...mobile, warehouseId: null })).rejects.toBeDefined();
    await expect(call({ ...pop, warehouseId: 4n })).rejects.toBeDefined();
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
  it('줄마다 입하 한 건은 모바일만 · 본문 공장이 단말 공장이어야 하고 작업자를 심는다', async () => {
    const key = 'POST /logistics/inbound-receipts:per-line';
    const req = request({}, { plantId: 3, lines: [{ receivedQty: 1 }] });
    await assertTerminalLogisticsScope(prisma(), req, key, mobile);
    expect(currentTerminalLogisticsWorkerId(req)).toBe(5n);
    await expect(assertTerminalLogisticsScope(prisma(), request({}, { plantId: 4, lines: [] }), key, mobile)).rejects.toBeDefined();
    await expect(assertTerminalLogisticsScope(prisma(), request({}, { plantId: 3, lines: [] }), key, pop)).rejects.toBeDefined();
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
