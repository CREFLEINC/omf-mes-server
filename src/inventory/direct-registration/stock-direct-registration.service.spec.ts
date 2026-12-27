import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import type { StockDirectRegistrationCreate } from './stock-direct-registration-rules';
import { StockDirectRegistrationService } from './stock-direct-registration.service';

type Row = Record<string, unknown>;

function setup(seed: { row?: Partial<Row>; lastApproval?: string | null; itemType?: string }) {
  const row: Row = {
    stock_direct_registration_id: 11n, registration_no: 'SDR-20261202-0001', plant_id: 2n, lot_type_code: 'MATERIAL',
    item_id: 1n, qty: new Prisma.Decimal(100), uom_id: 5n, warehouse_id: 3n, location_id: 31n,
    target_routing_operation_id: null, source_process_id: null, manufactured_on: new Date('2026-12-02'),
    package_uom_id: 9n, package_count: 4, qty_per_package: new Prisma.Decimal(25), reason_code: 'OTHER', remarks: null,
    status_code: 'REGISTERED', version_no: 1, inspection_request_no: 'IRQ-20261202-0007', ...seed.row,
  };
  const lotUpdates: Row[] = [];
  const lotCreates: Row[] = [];
  /** 반영의 등록 상태 쓰기(`$executeRaw`)에 넘긴 값들. */
  const postedUpdates: unknown[][] = [];
  const rowUpdates: Row[] = [];
  const rowCreates: Row[] = [];
  const inspectionRequests: Row[] = [];
  const lookups = {
    code_value: { findMany: async () => [{ code: 'OTHER', code_group: { group_code: 'STOCK_DIRECT_REGISTRATION_REASON' } }] },
    item: { findUnique: async () => ({ is_active: true, item_type_code: seed.itemType ?? 'RAW_MATERIAL', base_uom_id: 5n }) },
    uom: { findUnique: async () => ({ uom_id: 9n }) },
    warehouse: { findUnique: async () => ({ plant_id: 2n, is_active: true, warehouse_type_code: 'RAW' }) },
    location: { findFirst: async () => ({ location_id: 31n }) },
    plant: {
      findUnique: async () => ({ plant_id: 2n }),
      findUniqueOrThrow: async () => ({ timezone_code: 'Asia/Ho_Chi_Minh' }),
    },
    routing_operation: {
      findFirst: async () => ({ routing_id: 70n, operation_seq: 20 }),
      findMany: async () => [
        { operation_seq: 10, is_subcontract: false, process: { process_id: 101n, process_code: 'INJ', process_name: '사출' } },
        { operation_seq: 20, is_subcontract: false, process: { process_id: 102n, process_code: 'ASM', process_name: '조립' } },
      ],
    },
  };
  const tx = {
    ...lookups,
    $queryRaw: async () => [{ status_code: row.status_code, version_no: row.version_no, stock_direct_registration_batch_id: null }],
    $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => { postedUpdates.push(values); return 1; },
    approval_request: { findFirst: async () => (seed.lastApproval === null ? null : { status_code: seed.lastApproval ?? 'APPROVED' }) },
    stock_direct_registration: {
      create: async (a: { data: Row }) => { rowCreates.push(a.data); return { stock_direct_registration_id: 11n }; },
      update: async (a: { data: Row }) => { rowUpdates.push(a.data); return {}; },
      findUniqueOrThrow: async () => row,
    },
    lot: {
      update: async (a: { data: Row }) => { lotUpdates.push(a.data); return {}; },
      count: async () => 0,
      createManyAndReturn: jest.fn(async (a: { data: Row[] }) => {
        lotCreates.push(...a.data);
        return a.data.map((data, i) => ({ lot_id: 900n + BigInt(i), lot_no: data.lot_no }));
      }),
    },
    inspection_request: {
      create: async (a: { data: Row }) => { inspectionRequests.push(a.data); return {}; },
      createMany: async (a: { data: Row[] }) => { inspectionRequests.push(...a.data); return { count: a.data.length }; },
    },
    code_value: { ...lookups.code_value, findFirst: async () => ({ code_name: '기타' }) },
  };
  const prisma = {
    ...lookups,
    stock_direct_registration: { findUnique: async () => row },
    lot: { count: async () => 0 },
    $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
  };
  const numbering = { next: jest.fn(async (type: string) => `${type}-1`) };
  let onApproved: ((t: unknown, id: bigint, actor: bigint, at: Date) => Promise<void>) | undefined;
  const approvals = {
    request: jest.fn(async () => ({ approvalRequestId: 501n })),
    onFinalApproval: jest.fn((_type: string, target: string, handler: typeof onApproved) => {
      if (target === 'STOCK_DIRECT_REGISTRATION') onApproved = handler;
    }),
  };
  const lots = { createWithin: jest.fn(async (): Promise<{ lot_id: bigint }> => ({ lot_id: 900n })) };
  const posting = { postMany: jest.fn(async () => []) };
  const queries = { get: jest.fn(async () => ({ stockDirectRegistrationId: 11 })) };
  const service = new StockDirectRegistrationService(
    prisma as never, numbering as never, approvals as never, lots as never, posting as never, queries as never,
  );
  service.onModuleInit();
  /** 마지막 승인 — 결재 코어가 같은 트랜잭션에서 부르는 후처리를 그대로 부른다. */
  const approve = () => {
    if (!onApproved) throw new Error('마지막 승인 후처리가 등록되지 않았습니다.');
    return onApproved(tx, 11n, 7n, APPROVED_AT);
  };
  const create = (input: StockDirectRegistrationCreate) => service.create(input, 7, (work) => prisma.$transaction(work as never) as never);
  return {
    service, create, approvals, lots, posting, numbering, lotUpdates, lotCreates, postedUpdates, rowUpdates, rowCreates, inspectionRequests, approve,
    createLots: tx.lot.createManyAndReturn,
  };
}

const APPROVED_AT = new Date('2026-12-02T03:00:00.000Z');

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
    const { create, approvals, rowUpdates } = setup({});
    await create({ lotTypeCode: 'MATERIAL', itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' });
    expect(approvals.request).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approvalTypeCode: 'STOCK_DIRECT_REGISTRATION', targetTypeCode: 'STOCK_DIRECT_REGISTRATION', targetId: 11n, reason: '기타',
    }));
    expect(rowUpdates).toContainEqual({ approval_request_id: 501n });
  });

  it('마지막 승인 후처리를 「재고 직접 등록」 결재 종류 · 등록 한 건 대상에 등록한다', () => {
    const { approvals } = setup({});
    expect(approvals.onFinalApproval)
      .toHaveBeenCalledWith('STOCK_DIRECT_REGISTRATION', 'STOCK_DIRECT_REGISTRATION', expect.any(Function));
  });

  it('승인 반영 — 이미 반영된 등록이면 STATE_LOCKED 로 던져 승인째 되돌리고 LOT 을 만들지 않는다', async () => {
    const posted = setup({ row: { status_code: 'POSTED' } });
    expect(await codeOf(posted.approve())).toBe('STATE_LOCKED');
    expect(posted.lots.createWithin).not.toHaveBeenCalled();
    expect(posted.lotCreates).toEqual([]);
  });

  it('승인 반영 — 자재는 정상 LOT(원천 STOCK_DIRECT_REGISTRATION) + 포장 칸 + 원장 한 줄(정상 · 가용 · 자사)', async () => {
    const { posting, lotCreates, postedUpdates, approve } = setup({});
    await approve();
    expect(lotCreates).toHaveLength(1);
    expect(lotCreates[0]).toMatchObject({
      lot_type_code: 'MATERIAL', source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: 11n, status_code: 'NORMAL',
      package_uom_id: 9n, package_count: 4, completed_at: null,
    });
    expect((lotCreates[0].initial_qty as Prisma.Decimal).toNumber()).toBe(100);
    expect(lotCreates[0]).not.toHaveProperty('lifecycle_status_code');
    const [input] = (posting.postMany.mock.calls[0] as unknown as [unknown, { lines: { to: Row }[] }[]])[1];
    expect(input.lines.map((line) => line.to)).toEqual([{ warehouseId: 3, locationId: 31, qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' }]);
    expect(postedUpdates[0]).toEqual(expect.arrayContaining(['POSTED', ['11'], ['900']]));
  });

  it('승인 반영 — 생산은 마감(완료 시각) · 실적 반영(ACTIVE)으로 만든다 — 분리한 자식 LOT 도 라벨을 받는다', async () => {
    const { lotCreates, posting, approve } = setup({ itemType: 'FINISHED', row: { lot_type_code: 'PRODUCTION', package_uom_id: null, package_count: null, qty_per_package: null } });
    await approve();
    expect(lotCreates[0].completed_at).toEqual(APPROVED_AT);
    expect(lotCreates[0].lifecycle_status_code).toBe('ACTIVE');
    expect(posting.postMany).toHaveBeenCalled();
  });

  it('승인 반영 — 반제품은 창고 재고 없이 LOT 만 만든다(원장 없음)', async () => {
    const { posting, lots, lotUpdates, approve } = setup({
      itemType: 'FINISHED',
      row: { lot_type_code: 'WIP', warehouse_id: null, location_id: null, target_routing_operation_id: 77n, source_process_id: 101n,
        package_uom_id: null, package_count: null, qty_per_package: null },
    });
    await approve();
    expect(lots.createWithin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lotTypeCode: 'WIP' }), 7);
    expect(lotUpdates[0]).toEqual({ completed_at: APPROVED_AT, lifecycle_status_code: 'ACTIVE' });
    expect(posting.postMany).not.toHaveBeenCalled();
  });

  it('고쳐 다시 상신 — 반려된 등록만', async () => {
    const { service } = setup({ lastApproval: 'PENDING' });
    const input = { lotTypeCode: 'MATERIAL' as const, itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' };
    expect(await codeOf(service.resubmit(11, 1, input, 7))).toBe('STATE_LOCKED');
    const rejected = setup({ lastApproval: 'REJECTED' });
    await rejected.service.resubmit(11, 1, input, 7);
    expect(rejected.approvals.request).toHaveBeenCalledTimes(1);
  });

  it('고쳐 다시 상신 — 반영된 등록은 STATE_LOCKED, 다른 사람이 먼저 고쳤으면(버전 다름) 409', async () => {
    const input = { lotTypeCode: 'MATERIAL' as const, itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' };
    const posted = setup({ row: { status_code: 'POSTED' }, lastApproval: 'APPROVED' });
    expect(await codeOf(posted.service.resubmit(11, 1, input, 7))).toBe('STATE_LOCKED');
    const stale = setup({ row: { version_no: 2 }, lastApproval: 'REJECTED' });
    await expect(stale.service.resubmit(11, 1, input, 7)).rejects.toMatchObject({ status: 409 });
    expect(stale.approvals.request).not.toHaveBeenCalled();
  });

  it('승인 반영 — LOT 번호가 동시에 매겨져 겹치면(P2002 lot_no) 409 로 알려 승인째 되돌린다', async () => {
    const { createLots, posting, approve } = setup({});
    createLots.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test', meta: { target: ['lot_no'] } }),
    );
    await expect(approve()).rejects.toMatchObject({ status: 409 });
    expect(posting.postMany).not.toHaveBeenCalled();
  });

  it('등록 — 검사 생략 기록 번호를 트랜잭션 밖에서 미리 받아 등록 행에 둔다(omf-all-around#383)', async () => {
    const { create, numbering, rowCreates } = setup({});
    await create({ lotTypeCode: 'MATERIAL', itemId: 1, quantity: 100, warehouseId: 3, locationId: 31, reasonCode: 'OTHER' });
    expect(numbering.next).toHaveBeenCalledWith('INSPECTION_REQUEST', 2n, expect.any(String));
    expect(rowCreates[0]).toMatchObject({ inspection_request_no: 'INSPECTION_REQUEST-1' });
  });

  it('승인 반영 — 자재는 IQC 생략(SKIPPED · DEFAULT) 기록을 LOT 대상으로 남긴다(기준과 상관없이)', async () => {
    const { inspectionRequests, numbering, approve } = setup({});
    await approve();
    expect(inspectionRequests).toEqual([expect.objectContaining({
      inspection_request_no: 'IRQ-20261202-0007', inspection_type_code: 'IQC', inspection_plan_version_id: null,
      target_type_code: 'LOT', target_id: 900n, lot_id: 900n, item_id: 1n, uom_id: 5n,
      status_code: 'SKIPPED', skip_basis_code: 'DEFAULT', requested_at: APPROVED_AT, created_by: 7n,
    })]);
    expect((inspectionRequests[0].target_qty as Prisma.Decimal).toNumber()).toBe(100);
    // 미리 받아 둔 번호를 쓴다 — 결재 트랜잭션 안에서 채번하지 않는다.
    expect(numbering.next).not.toHaveBeenCalled();
  });

  it('승인 반영 — 생산 · 반제품은 W/O 없는 PQC 생략 기록이다', async () => {
    const production = setup({ itemType: 'FINISHED', row: { lot_type_code: 'PRODUCTION', package_uom_id: null, package_count: null, qty_per_package: null } });
    await production.approve();
    expect(production.inspectionRequests[0]).toMatchObject({ inspection_type_code: 'PQC', target_type_code: 'LOT', status_code: 'SKIPPED' });
    expect(production.inspectionRequests[0]).not.toHaveProperty('work_order_id');
    const wip = setup({
      itemType: 'FINISHED',
      row: { lot_type_code: 'WIP', warehouse_id: null, location_id: null, target_routing_operation_id: 77n, source_process_id: 101n,
        package_uom_id: null, package_count: null, qty_per_package: null },
    });
    await wip.approve();
    expect(wip.inspectionRequests[0]).toMatchObject({ inspection_type_code: 'PQC', skip_basis_code: 'DEFAULT' });
  });

  it('승인 반영 — 번호 없이 등록된 옛 행은 그때 채번한다', async () => {
    const { inspectionRequests, numbering, approve } = setup({ row: { inspection_request_no: null } });
    await approve();
    expect(numbering.next).toHaveBeenCalledWith('INSPECTION_REQUEST', 2n, '2026-12-02');
    expect(inspectionRequests[0].inspection_request_no).toBe('INSPECTION_REQUEST-1');
  });

  it('승인 반영 — 업무일은 그 공장의 오늘(plant.timezone_code)이다', async () => {
    const { posting, approve } = setup({});
    await approve();
    expect(posting.postMany).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ businessDate: '2026-12-02' })]);
  });
});
