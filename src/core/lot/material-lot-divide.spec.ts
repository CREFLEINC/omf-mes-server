import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { issueMaterialLotBatchWithin } from './lot-registry-batch';
import { divideMaterialLotWithin } from './material-lot-divide';

jest.mock('./lot-registry-batch', () => ({
  ...jest.requireActual<typeof import('./lot-registry-batch')>('./lot-registry-batch'),
  issueMaterialLotBatchWithin: jest.fn(),
}));

/** 대기 자재 관리 LOT 나누기(사용자 2026-12-02) — 포장 단위(LOT 하나의 수량)로 나눈다. */
describe('divideMaterialLotWithin', () => {
  const issue = issueMaterialLotBatchWithin as jest.MockedFunction<typeof issueMaterialLotBatchWithin>;
  const LOT_NO = 'A|1000|261123|S|0001';
  const tx = (lot: Record<string, unknown> = {}, options: { printed?: number; line?: bigint | null; mode?: string; supplierLotNo?: string } = {}) => {
    let next = 500n;
    issue.mockReset().mockImplementation(async (_tx, input) => ({ batchId: 1n, lotIds: Array.from({ length: input.lotCount }, () => (next += 1n)) }));
    const updates: Record<string, unknown>[] = [];
    const plans: unknown[] = [];
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([{
        lot_id: 10n, lot_no: LOT_NO, plant_id: 3n, item_id: 7n, lot_type_code: 'MATERIAL', lifecycle_status_code: 'WAITING',
        source_type_code: 'MATERIAL_LOT_BATCH', source_id: 90n, initial_qty: new Prisma.Decimal(1000), package_uom_id: null, qty_per_package: null, qty_per_box: null, ...lot,
      }]),
      document_issue_log: { count: jest.fn().mockResolvedValue(options.printed ?? 0) },
      material_lot_batch: {
        findUnique: jest.fn().mockResolvedValue({ supplier_id: 5n }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ creation_mode_code: options.mode ?? 'AUTO' }),
      },
      material_lot_po_plan: {
        findUnique: jest.fn().mockResolvedValue(options.line === null ? null : { purchase_order_line_id: options.line ?? 11n }),
        createMany: jest.fn(async ({ data }: { data: unknown[] }) => plans.push(...data)),
      },
      lot_external_identifier: {
        findFirst: jest.fn().mockResolvedValue(options.supplierLotNo === undefined ? null : { external_identifier: options.supplierLotNo }),
      },
      item: { findUnique: jest.fn().mockResolvedValue({ item_code: 'A' }) },
      partner: { findUnique: jest.fn().mockResolvedValue({ partner_code: 'S' }) },
      lot: {
        findUnique: jest.fn().mockResolvedValue({ plant_id: 3n, item_id: 7n, lot_type_code: 'MATERIAL', source_type_code: 'MATERIAL_LOT_BATCH', source_id: 90n }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => updates.push(data)),
      },
    } as unknown as Prisma.TransactionClient;
    return { client, updates, plans };
  };
  const actor = { channel: 'WEB' as const, appUserId: 9 };
  const divide = (client: Prisma.TransactionClient, lotQty: number) => divideMaterialLotWithin(client, 10n, { lotQty, businessDate: '2026-11-23' }, actor);
  const issued = () => issue.mock.calls.map(([, batch, , mode]) => [batch.lotQty, batch.lotCount, batch.package, batch.supplierLotNo, mode]);
  const codeOf = async (promise: Promise<unknown>): Promise<[number, string[]]> => {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ContractException);
    const contract = error as ContractException;
    return [contract.getStatus(), (contract.getResponse() as { errors: { code: string }[] }).errors.map((item) => item.code)];
  };

  it('⭐ 1,000 ÷ 300 → 300·300·300·100, 원래 LOT 이 첫 장이 된다 — 새 조각은 P/O 라인 몫·공급사 LOT 번호·만든 방식을 물려받는다', async () => {
    const { client, updates, plans } = tx({}, { supplierLotNo: 'SUP-77' });
    const divided = await divide(client, 300);

    expect(divided.lotIds).toEqual([10n, 501n, 502n, 503n]);
    expect([divided.oldLotNo, divided.oldQty.toNumber()]).toEqual([LOT_NO, 1000]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ lot_no: 'A|300|261123|S|0001', package_uom_id: null, package_count: null, qty_per_package: null });
    expect((updates[0].initial_qty as Prisma.Decimal).toNumber()).toBe(300);
    expect(issued()).toEqual([[300, 2, null, 'SUP-77', 'AUTO'], [100, 1, null, 'SUP-77', 'AUTO']]);
    expect(plans).toEqual([501n, 502n, 503n].map((lot_id) => ({ lot_id, purchase_order_line_id: 11n })));
  });

  it('딱 떨어지면 나머지 LOT 이 없다 — 1,000 ÷ 250 → 250 네 장', async () => {
    const { client } = tx();
    expect((await divide(client, 250)).lotIds).toEqual([10n, 501n, 502n, 503n]);
    expect(issued()).toEqual([[250, 3, null, null, 'AUTO']]);
  });

  it('수동 LOT(몫 기록 없음)은 조각도 몫 기록이 없고 MANUAL 을 물려받는다', async () => {
    const { client, plans } = tx({}, { line: null, mode: 'MANUAL' });
    await divide(client, 400);
    expect(issued()).toEqual([[400, 1, null, null, 'MANUAL'], [200, 1, null, null, 'MANUAL']]);
    expect(plans).toEqual([]);
  });

  it('패키징이 있던 LOT 은 조각마다 같은 봉지 크기로 다시 센다 — 배수면 n × 봉지, 낱개가 섞이면 없음', async () => {
    const { client, updates } = tx({ initial_qty: new Prisma.Decimal(100), package_uom_id: 31n, qty_per_package: new Prisma.Decimal(10) });
    await divide(client, 30);
    expect(updates[0]).toMatchObject({ package_uom_id: 31, package_count: 3, qty_per_package: 10 });
    expect(issued()).toEqual([
      [30, 2, { uomId: 31, count: 3, qtyPerPackage: 10 }, null, 'AUTO'], [10, 1, { uomId: 31, count: 1, qtyPerPackage: 10 }, null, 'AUTO'],
    ]);
    const odd = tx({ initial_qty: new Prisma.Decimal(100), package_uom_id: 31n, qty_per_package: new Prisma.Decimal(10) });
    await divide(odd.client, 45);
    expect(odd.updates[0]).toMatchObject({ package_uom_id: null, package_count: null });
    expect(issued()).toEqual([[45, 1, null, null, 'AUTO'], [10, 1, { uomId: 31, count: 1, qtyPerPackage: 10 }, null, 'AUTO']]);
  });

  it('포장 단위가 0 이하·LOT 수량 이상이거나 200장을 넘으면 400 RANGE(소수 7자리도) — 아무것도 고치지 않는다', async () => {
    const { client, updates } = tx();
    // 333.3333333 은 네 장으로 나뉘지만 수량 칸(소수 6자리)에 담기지 않아 조각 합이 원래 수량과 달라진다.
    for (const lotQty of [0, -1, 1000, 1500, 4.9, 333.3333333]) {
      expect(await codeOf(divide(client, lotQty))).toEqual([400, ['RANGE']]);
    }
    expect(updates).toEqual([]);
    expect(issue).not.toHaveBeenCalled();
    // 딱 200장은 된다.
    expect((await divide(client, 5)).lotIds).toHaveLength(200);
  });

  it('출력한 LOT 은 409 ALREADY_PRINTED, 대기가 아니면 409 STATE_LOCKED', async () => {
    expect(await codeOf(divide(tx({}, { printed: 1 }).client, 300))).toEqual([409, ['ALREADY_PRINTED']]);
    expect(await codeOf(divide(tx({ lifecycle_status_code: 'ACTIVE' }).client, 300))).toEqual([409, ['STATE_LOCKED']]);
    expect(issue).not.toHaveBeenCalled();
  });
});
