import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { StockDirectRegistrationLinkService } from './stock-direct-registration-link.service';

type Row = Record<string, unknown>;
const D = (value: number) => new Prisma.Decimal(value);

function setup(seed: { row?: Row; line?: Row; order?: Row | null; headerStatus?: string; erpPoNo?: string | null } = {}) {
  const row: Row = {
    stock_direct_registration_id: 11n, registration_no: 'SDR-20261202-0001', plant_id: 2n, lot_type_code: 'MATERIAL',
    item_id: 1n, qty: D(100), uom_id: 5n, status_code: 'POSTED', version_no: 3, linked_at: null, ...seed.row,
  };
  const line: Row = {
    purchase_order_line_id: 40n, purchase_order_id: 4n, item_id: 1n, uom_id: 5n, cancelled_at: null,
    ordered_qty: D(500), tolerance_over_qty: D(0), received_qty: D(380),
    purchase_order: { plant_id: 2n, supplier_id: 8n, status_code: seed.headerStatus ?? 'CONFIRMED',
      erp_purchase_order_no: seed.erpPoNo === undefined ? '4500001234' : seed.erpPoNo },
    ...seed.line,
  };
  const order = seed.order === null ? null : {
    production_order_id: 60n, plant_id: 2n, item_id: 1n, uom_id: 5n, status_code: 'RECEIVED',
    erp_order_no: 'PD2612020001', erp_operation_no: '020', ...seed.order,
  };
  const lineUpdates: Row[] = [];
  const rowUpdates: Row[] = [];
  const tx = {
    $queryRaw: jest.fn(async () => [{ status_code: row.status_code, version_no: row.version_no }]),
    stock_direct_registration: {
      findUnique: async () => row,
      update: async (a: { data: Row }) => { rowUpdates.push(a.data); return {}; },
    },
    purchase_order_line: {
      findUnique: async () => ({ purchase_order_id: 4n }),
      findUniqueOrThrow: async () => line,
      update: async (a: { data: Row }) => { lineUpdates.push(a.data); return {}; },
    },
    production_order: { findUnique: async () => order },
  };
  const prisma = { $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx) };
  const outbox = { enqueue: jest.fn(async () => ({ integrationMessageId: 1n, alreadyQueued: false })) };
  const queries = { get: jest.fn(async () => ({ stockDirectRegistrationId: 11 })) };
  const service = new StockDirectRegistrationLinkService(prisma as never, outbox as never, queries as never);
  return { service, outbox, lineUpdates, rowUpdates };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ContractException) return (error.getResponse() as { errors: { code: string }[] }).errors[0].code;
    throw error;
  }
  return undefined;
}

describe('재고 직접 등록 ERP 연결 (omf-all-around#383)', () => {
  describe('[발주 연결]', () => {
    it('P/O 라인 받은 수량을 등록 수량만큼 올리고, 등록에 연결을 남기고, 구매입고(IF-GR-SEND)를 등록번호 키로 적재한다', async () => {
      const { service, outbox, lineUpdates, rowUpdates } = setup();
      await service.linkPurchaseOrder(11, 3, 40, 7);
      expect(lineUpdates).toEqual([{ received_qty: { increment: D(100) }, updated_by: 7n }]);
      expect(rowUpdates[0]).toMatchObject({ purchase_order_line_id: 40n, linked_by: 7n, version_no: { increment: 1 } });
      expect(rowUpdates[0].linked_at).toBeInstanceOf(Date);
      expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), {
        interfaceCode: 'IF-GR-SEND',
        messageKey: 'IF-GR-SEND:SDR:SDR-20261202-0001',
        targetTypeCode: 'STOCK_DIRECT_REGISTRATION',
        targetId: 11n,
        payload: { registrationNo: 'SDR-20261202-0001' },
      });
    });

    it.each([
      ['다른 품목', { line: { item_id: 2n } }],
      ['다른 단위', { line: { uom_id: 6n } }],
      ['취소된 라인', { line: { cancelled_at: new Date() } }],
      ['닫힌 발주', { headerStatus: 'CLOSED' }],
      ['ERP 발주가 아님', { erpPoNo: null }],
    ])('%s 이면 400 INVALID — 받은 수량도 메시지도 그대로', async (_name, seed) => {
      const { service, outbox, lineUpdates } = setup(seed);
      expect(await codeOf(service.linkPurchaseOrder(11, 3, 40, 7))).toBe('INVALID');
      expect(lineUpdates).toEqual([]);
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('발주 + 초과 허용치를 넘으면 400 QTY_EXCEEDS_ORDERED(입고 뒤 배정과 같은 한도)', async () => {
      const over = setup({ line: { received_qty: D(450) } });
      expect(await codeOf(over.service.linkPurchaseOrder(11, 3, 40, 7))).toBe('QTY_EXCEEDS_ORDERED');
      const tolerated = setup({ line: { received_qty: D(450), tolerance_over_qty: D(50) } });
      await tolerated.service.linkPurchaseOrder(11, 3, 40, 7);
      expect(tolerated.lineUpdates).toHaveLength(1);
    });

    it('생산 · 반제품 등록은 400 INVALID', async () => {
      expect(await codeOf(setup({ row: { lot_type_code: 'PRODUCTION' } }).service.linkPurchaseOrder(11, 3, 40, 7))).toBe('INVALID');
      expect(await codeOf(setup({ row: { lot_type_code: 'WIP' } }).service.linkPurchaseOrder(11, 3, 40, 7))).toBe('INVALID');
    });
  });

  describe('[작업지시 연결]', () => {
    const production = { lot_type_code: 'PRODUCTION' };

    it('ERP 생산입고(IF-WO-CLOSE-SEND)를 등록번호 키로 적재한다 — P/O · MES W/O 는 건드리지 않는다', async () => {
      const { service, outbox, lineUpdates, rowUpdates } = setup({ row: production });
      await service.linkProductionOrder(11, 3, 60, 7);
      expect(rowUpdates[0]).toMatchObject({ production_order_id: 60n, linked_by: 7n });
      expect(lineUpdates).toEqual([]);
      expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        interfaceCode: 'IF-WO-CLOSE-SEND', messageKey: 'IF-WO-CLOSE-SEND:SDR:SDR-20261202-0001',
        targetTypeCode: 'STOCK_DIRECT_REGISTRATION', targetId: 11n,
      }));
    });

    it.each([
      ['없는 ERP W/O', null],
      ['ERP W/O 가 아님(MES 내부)', { erp_order_no: null }],
      ['다른 품목', { item_id: 2n }],
      ['다른 공장', { plant_id: 3n }],
      ['기본단위가 아님', { uom_id: 6n }],
      ['취소된 ERP W/O', { status_code: 'CANCELLED' }],
      ['공정번호 없음', { erp_operation_no: null }],
    ])('%s 이면 400 INVALID', async (_name, order) => {
      const { service, outbox } = setup({ row: production, order });
      expect(await codeOf(service.linkProductionOrder(11, 3, 60, 7))).toBe('INVALID');
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('반제품 · 자재 등록은 400 INVALID', async () => {
      expect(await codeOf(setup({ row: { lot_type_code: 'WIP' } }).service.linkProductionOrder(11, 3, 60, 7))).toBe('INVALID');
      expect(await codeOf(setup().service.linkProductionOrder(11, 3, 60, 7))).toBe('INVALID');
    });
  });

  it('반영 전 등록 · 이미 연결한 등록은 STATE_LOCKED', async () => {
    expect(await codeOf(setup({ row: { status_code: 'REGISTERED' } }).service.linkPurchaseOrder(11, 3, 40, 7))).toBe('STATE_LOCKED');
    const linked = setup({ row: { linked_at: new Date(), purchase_order_line_id: 40n } });
    expect(await codeOf(linked.service.linkPurchaseOrder(11, 3, 40, 7))).toBe('STATE_LOCKED');
    expect(linked.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('버전이 다르면 409 — 연결하지 않는다', async () => {
    const { service, outbox, lineUpdates } = setup();
    await expect(service.linkPurchaseOrder(11, 2, 40, 7)).rejects.toMatchObject({ status: 409 });
    expect(lineUpdates).toEqual([]);
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });
});
