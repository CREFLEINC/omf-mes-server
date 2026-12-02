import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { StockDirectRegistrationService } from './stock-direct-registration.service';

type Row = Record<string, unknown>;

function setup(seed: { row?: Partial<Row>; lastApproval?: string | null; itemType?: string }) {
  const row: Row = {
    stock_direct_registration_id: 11n, registration_no: 'SDR-20261202-0001', plant_id: 2n, lot_type_code: 'MATERIAL',
    item_id: 1n, qty: new Prisma.Decimal(100), uom_id: 5n, warehouse_id: 3n, location_id: 31n,
    target_routing_operation_id: null, source_process_id: null, manufactured_on: new Date('2026-12-02'),
    package_uom_id: 9n, package_count: 4, qty_per_package: new Prisma.Decimal(25), reason_code: 'OTHER', remarks: null,
    status_code: 'REGISTERED', version_no: 1, ...seed.row,
  };
  const lotUpdates: Row[] = [];
  const rowUpdates: Row[] = [];
  const tx = {
    $queryRaw: async () => [{ status_code: row.status_code, version_no: 1 }],
    approval_request: { findFirst: async () => (seed.lastApproval === null ? null : { status_code: seed.lastApproval ?? 'APPROVED' }) },
    stock_direct_registration: {
      create: async () => ({ stock_direct_registration_id: 11n }),
      update: async (a: { data: Row }) => { rowUpdates.push(a.data); return {}; },
    },
    lot: { update: async (a: { data: Row }) => { lotUpdates.push(a.data); return {}; } },
    code_value: { findFirst: async () => ({ code_name: '기타' }) },
  };
  const prisma = {
    stock_direct_registration: { findUnique: async () => row },
    lot: { count: async () => 0 },
    code_value: { findMany: async () => [{ code: 'OTHER', code_group: { group_code: 'STOCK_DIRECT_REGISTRATION_REASON' } }] },
    item: { findUnique: async () => ({ is_active: true, item_type_code: seed.itemType ?? 'RAW_MATERIAL', base_uom_id: 5n }) },
    uom: { findUnique: async () => ({ uom_id: 9n }) },
    warehouse: { findUnique: async () => ({ plant_id: 2n, is_active: true }) },
    location: { findFirst: async () => ({ location_id: 31n }) },
    plant: { findUnique: async () => ({ plant_id: 2n }) },
    routing_operation: {
      findFirst: async () => ({ routing_id: 70n, operation_seq: 20 }),
      findMany: async () => [
        { operation_seq: 10, is_subcontract: false, process: { process_id: 101n, process_code: 'INJ', process_name: '사출' } },
        { operation_seq: 20, is_subcontract: false, process: { process_id: 102n, process_code: 'ASM', process_name: '조립' } },
      ],
    },
    $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
  };
  const numbering = { next: jest.fn(async (type: string) => `${type}-1`) };
  const approvals = { request: jest.fn(async () => ({ approvalRequestId: 501n })) };
  const lots = { createWithin: jest.fn(async () => ({ lot_id: 900n })) };
  const posting = { post: jest.fn(async () => ({})) };
  const queries = { get: jest.fn(async () => ({ stockDirectRegistrationId: 11 })) };
  const service = new StockDirectRegistrationService(
    prisma as never, numbering as never, approvals as never, lots as never, posting as never, queries as never,
  );
  return { service, approvals, lots, posting, lotUpdates, rowUpdates };
}

const POST = { businessDate: '2026-12-02', occurredAt: '2026-12-02T03:00:00.000Z' };

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ContractException) return (error.getResponse() as { errors: { code: string }[] }).errors[0].code;
    throw error;
  }
  return undefined;
}

describe('재고 직접 등록 서비스 (omf-all-around#376)', () => {
  it('등록 — 등록 기록과 결재 요청을 한 트랜잭션에서 만든다', async () => {
    const { service, approvals, rowUpdates } = setup({});
    await service.create({ lotTypeCode: 'MATERIAL', itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' }, 7);
    expect(approvals.request).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approvalTypeCode: 'STOCK_DIRECT_REGISTRATION', targetTypeCode: 'STOCK_DIRECT_REGISTRATION', targetId: 11n, reason: '기타',
    }));
    expect(rowUpdates).toContainEqual({ approval_request_id: 501n });
  });

  it('반영 — 결재 중이면 APPROVAL_IN_PROGRESS, 반려면 APPROVAL_REQUIRED 로 막고 LOT 을 만들지 않는다', async () => {
    const pending = setup({ lastApproval: 'PENDING' });
    expect(await codeOf(pending.service.post(11, 1, POST, 7))).toBe('APPROVAL_IN_PROGRESS');
    const rejected = setup({ lastApproval: 'REJECTED' });
    expect(await codeOf(rejected.service.post(11, 1, POST, 7))).toBe('APPROVAL_REQUIRED');
    expect(rejected.lots.createWithin).not.toHaveBeenCalled();
  });

  it('반영 — 자재는 정상 LOT(원천 STOCK_DIRECT_REGISTRATION) + 포장 칸 + 원장 한 줄(정상 · 가용 · 자사)', async () => {
    const { service, lots, posting, lotUpdates, rowUpdates } = setup({});
    await service.post(11, 1, POST, 7);
    expect(lots.createWithin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      lotTypeCode: 'MATERIAL', sourceTypeCode: 'STOCK_DIRECT_REGISTRATION', sourceId: 11, initialQty: 100,
    }), 7);
    expect(lotUpdates[0]).toMatchObject({ package_uom_id: 9n, package_count: 4, completed_at: null });
    expect(lotUpdates[0]).not.toHaveProperty('lifecycle_status_code');
    const line = (posting.post.mock.calls[0] as unknown as [unknown, { lines: { to: Row }[] }])[1].lines[0];
    expect(line.to).toEqual({ warehouseId: 3, locationId: 31, qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' });
    expect(rowUpdates[0]).toMatchObject({ status_code: 'POSTED', lot_id: 900n });
  });

  it('반영 — 생산은 마감(완료 시각) · 실적 반영(ACTIVE)으로 만든다 — 분리한 자식 LOT 도 라벨을 받는다', async () => {
    const { service, lotUpdates, posting } = setup({ itemType: 'FINISHED', row: { lot_type_code: 'PRODUCTION', package_uom_id: null, package_count: null, qty_per_package: null } });
    await service.post(11, 1, POST, 7);
    expect(lotUpdates[0].completed_at).toEqual(new Date(POST.occurredAt));
    expect(lotUpdates[0].lifecycle_status_code).toBe('ACTIVE');
    expect(posting.post).toHaveBeenCalled();
  });

  it('반영 — 반제품은 창고 재고 없이 LOT 만 만든다(원장 없음)', async () => {
    const { service, posting, lots } = setup({
      itemType: 'FINISHED',
      row: { lot_type_code: 'WIP', warehouse_id: null, location_id: null, target_routing_operation_id: 77n, source_process_id: 101n,
        package_uom_id: null, package_count: null, qty_per_package: null },
    });
    await service.post(11, 1, POST, 7);
    expect(lots.createWithin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lotTypeCode: 'WIP' }), 7);
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('고쳐 다시 상신 — 반려된 등록만', async () => {
    const { service } = setup({ lastApproval: 'PENDING' });
    const input = { lotTypeCode: 'MATERIAL' as const, itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' };
    expect(await codeOf(service.resubmit(11, 1, input, 7))).toBe('STATE_LOCKED');
    const rejected = setup({ lastApproval: 'REJECTED' });
    await rejected.service.resubmit(11, 1, input, 7);
    expect(rejected.approvals.request).toHaveBeenCalledTimes(1);
  });
});
