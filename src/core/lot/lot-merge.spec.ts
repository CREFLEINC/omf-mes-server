import { Prisma } from '@prisma/client';

import type { InventoryPostingService } from '../inventory-posting';
import { mergeSplitLotWithin } from './lot-merge';
import { splitLotNoFamily } from './lot-number';

/** 피킹 봉지 빼기의 코어 — 봉지 → 상자 합침(사용자 결정 2026-12-21). */
describe('mergeSplitLotWithin', () => {
  const PARENT_NO = 'A|1000|260731|S|0001';
  const D = (value: number) => new Prisma.Decimal(value);
  const row = (over: Partial<Record<string, unknown>> = {}) => ({
    lot_id: 91n, warehouse_id: 2n, location_id: 30n, item_id: 7n, uom_id: 1n,
    quality_status_code: 'PASS', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWN', owner_partner_id: null,
    on_hand_qty: D(25), reserved_qty: D(0), picked_qty: D(0), blocked_qty: D(0), ...over,
  });
  const bag = (over: Partial<Record<string, unknown>> = {}) => ({ lot_id: 91n, parent_lot_id: 10n as bigint | null, lifecycle_status_code: null as string | null, plant_id: 3n, ...over });
  const setup = (opts: {
    bags?: ReturnType<typeof bag>[]; relations?: { source_lot_id: bigint; target_lot_id: bigint }[]; rows?: ReturnType<typeof row>[]; alreadyPosted?: boolean;
  } = {}) => {
    const sql: string[] = [];
    const values: unknown[][] = [];
    const bags = opts.bags ?? [bag()];
    const rows = opts.rows ?? [row({ lot_id: 10n, on_hand_qty: D(975) }), row()];
    const client = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
        sql.push(strings.join('?'));
        values.push(args);
        return strings.join('?').includes('inventory_balance') ? rows : [];
      }),
      lot: {
        findMany: jest.fn(async ({ select }: { select: Record<string, boolean> }) => (select.parent_lot_id ? bags : [{ lot_no: PARENT_NO }])),
        updateMany: jest.fn(),
      },
      lot_relation: {
        findMany: jest.fn().mockResolvedValue(opts.relations ?? bags.map((each) => ({ source_lot_id: each.parent_lot_id, target_lot_id: each.lot_id }))),
      },
      lot_lifecycle_history: { createMany: jest.fn() },
    };
    const posting = {
      post: jest.fn().mockResolvedValue({ inventoryTransactionId: 77n, businessDate: '2026-12-21', alreadyPosted: opts.alreadyPosted ?? false }),
    };
    return { client, tx: client as unknown as Prisma.TransactionClient, posting, svc: posting as unknown as InventoryPostingService, sql, values };
  };
  const input = {
    childLotIds: [91n], businessDate: '2026-12-21', occurredAt: new Date('2026-12-21T02:00:00Z'),
    sourceDocumentTypeCode: 'PICKING_LINE', sourceDocumentId: 55n, transactionNo: 'PK-0001-L1-M1', createdBy: 9,
  };
  const at = { warehouseId: 2, locationId: 30, qualityStatusCode: 'PASS', inventoryStatusCode: 'AVAILABLE' };
  const history = (lotId: bigint, from: string | null) => ({
    lot_id: lotId, from_lifecycle_status_code: from, to_lifecycle_status_code: 'VOIDED', transition_code: 'L7',
    source_document_type_code: 'PICKING_LINE', source_document_id: 55n, changed_at: input.occurredAt,
  });

  it('봉지 재고를 같은 위치·품질·재고 상태·소유 그대로 상자 LOT 으로 옮기는 원장 한 건을 쓴다', async () => {
    const { tx, svc, posting } = setup();
    await mergeSplitLotWithin(tx, svc, input);
    expect(posting.post).toHaveBeenCalledTimes(1);
    expect(posting.post).toHaveBeenCalledWith(tx, expect.objectContaining({
      businessDate: '2026-12-21', occurredAt: input.occurredAt, transactionTypeCode: 'LOT_MERGE', transactionNo: 'PK-0001-L1-M1',
      statusCode: 'POSTED', plantId: 3, sourceDocumentTypeCode: 'PICKING_LINE', sourceDocumentId: 55,
      idempotencyKey: 'LOT_MERGE:PK-0001-L1-M1', createdBy: 9,
      lines: [
        { itemId: 7, qty: 25, uomId: 1, ownershipTypeCode: 'OWN', lotId: 91, from: at },
        { itemId: 7, qty: 25, uomId: 1, ownershipTypeCode: 'OWN', lotId: 10, to: at },
      ],
    }));
  });

  it('재고 행이 둘이면 행마다 원장 줄을 쓴다', async () => {
    const { tx, svc, posting } = setup({
      rows: [row({ lot_id: 10n, on_hand_qty: D(975) }), row(), row({ location_id: 31n, on_hand_qty: D(15), owner_partner_id: 4n })],
    });
    await mergeSplitLotWithin(tx, svc, input);
    const lines = posting.post.mock.calls[0][1].lines as Record<string, unknown>[];
    expect(lines).toHaveLength(4);
    expect(lines[2]).toEqual({ itemId: 7, qty: 15, uomId: 1, ownershipTypeCode: 'OWN', ownerPartnerId: 4, lotId: 91, from: { ...at, locationId: 31 } });
    expect(lines[3]).toEqual({ itemId: 7, qty: 15, uomId: 1, ownershipTypeCode: 'OWN', ownerPartnerId: 4, lotId: 10, to: { ...at, locationId: 31 } });
  });

  it('봉지 여럿을 원장 한 건 · 폐번 한 번 · 이력 한 번에 되돌린다 — 봉지마다 자기 부모로 간다', async () => {
    const { tx, svc, posting, client } = setup({
      bags: [bag(), bag({ lot_id: 92n, parent_lot_id: 11n, lifecycle_status_code: 'ACTIVE' })],
      rows: [row({ lot_id: 10n, on_hand_qty: D(975) }), row(), row({ lot_id: 92n, on_hand_qty: D(10) })],
    });
    await mergeSplitLotWithin(tx, svc, { ...input, childLotIds: [91n, 92n, 91n] });
    expect(posting.post).toHaveBeenCalledTimes(1);
    expect(posting.post.mock.calls[0][1].lines).toEqual([
      { itemId: 7, qty: 25, uomId: 1, ownershipTypeCode: 'OWN', lotId: 91, from: at },
      { itemId: 7, qty: 25, uomId: 1, ownershipTypeCode: 'OWN', lotId: 10, to: at },
      { itemId: 7, qty: 10, uomId: 1, ownershipTypeCode: 'OWN', lotId: 92, from: at },
      { itemId: 7, qty: 10, uomId: 1, ownershipTypeCode: 'OWN', lotId: 11, to: at },
    ]);
    expect(client.lot.updateMany).toHaveBeenCalledTimes(1);
    expect(client.lot.updateMany.mock.calls[0][0].where).toEqual({ lot_id: { in: [91n, 92n] } });
    expect(client.lot_lifecycle_history.createMany).toHaveBeenCalledWith({ data: [history(91n, null), history(92n, 'ACTIVE')] });
  });

  it.each([null, 'ACTIVE'])('봉지 생애를 폐번으로 바꾸고 L7 이력을 남긴다 — 생애가 %s 여도', async (lifecycle) => {
    const { tx, svc, client } = setup({ bags: [bag({ lifecycle_status_code: lifecycle })] });
    await mergeSplitLotWithin(tx, svc, input);
    expect(client.lot.updateMany).toHaveBeenCalledWith({
      where: { lot_id: { in: [91n] } },
      data: expect.objectContaining({ lifecycle_status_code: 'VOIDED', version_no: { increment: 1 } }),
    });
    expect(client.lot_lifecycle_history.createMany).toHaveBeenCalledWith({ data: [history(91n, lifecycle)] });
  });

  it('분할 계보와 상자 처음 수량은 건드리지 않는다', async () => {
    const { tx, svc, client } = setup();
    await mergeSplitLotWithin(tx, svc, input);
    expect(client.lot.updateMany).toHaveBeenCalledTimes(1);
    expect(client.lot.updateMany.mock.calls[0][0].where).toEqual({ lot_id: { in: [91n] } });
    expect(client.lot.updateMany.mock.calls[0][0].data).not.toHaveProperty('initial_qty');
    expect(Object.keys(client.lot_relation)).toEqual(['findMany']);
  });

  it.each([
    ['부모가 없음', { bags: [bag({ parent_lot_id: null })] }],
    ['SPLIT 계보가 없음', { relations: [] }],
    ['SPLIT 계보가 다른 부모의 것', { relations: [{ source_lot_id: 12n, target_lot_id: 91n }] }],
  ])('분할 자식이 아니면 던진다 — %s', async (_name, opts) => {
    const { tx, svc, posting } = setup(opts);
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('분할 자식이 아니다: LOT 91');
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('이미 폐번이면 던진다', async () => {
    const { tx, svc, posting, client } = setup({ bags: [bag({ lifecycle_status_code: 'VOIDED' })] });
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('되돌릴 수 없는 생애');
    expect(posting.post).not.toHaveBeenCalled();
    expect(client.lot.updateMany).not.toHaveBeenCalled();
  });

  it.each(['reserved_qty', 'picked_qty', 'blocked_qty'])('집힘·예약·차단이 남은 재고 행이면 던진다 — %s', async (column) => {
    const { tx, svc, posting } = setup({ rows: [row({ lot_id: 10n }), row({ [column]: D(25) })] });
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('집힘·예약·차단');
    expect(posting.post).not.toHaveBeenCalled();
  });

  it.each([
    ['행이 없음', [row({ lot_id: 10n })]],
    ['보유 0', [row({ lot_id: 10n }), row({ on_hand_qty: D(0) })]],
  ])('재고가 없으면 던진다 — %s', async (_name, rows) => {
    const { tx, svc, posting } = setup({ rows });
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('되돌릴 재고가 없다');
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('같은 원장 번호가 이미 있으면 던진다 — 재시도로 조용히 넘기지 않는다', async () => {
    const { tx, svc, client } = setup({ alreadyPosted: true });
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('합침 원장이 이미 있다');
    expect(client.lot.updateMany).not.toHaveBeenCalled();
    expect(client.lot_lifecycle_history.createMany).not.toHaveBeenCalled();
  });

  it('분할과 같은 번호 가족 자물쇠를 잡은 뒤 봉지·부모 LOT 의 잔액 행을 한 문장·id 순으로 잠근다', async () => {
    const { tx, svc, sql, values } = setup();
    await mergeSplitLotWithin(tx, svc, input);
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain('pg_advisory_xact_lock');
    expect(values[0][0]).toEqual([`lot-split:${splitLotNoFamily(PARENT_NO).lockKey}`]);
    expect(sql[1]).toMatch(/lot_id = ANY\(\?::bigint\[\]\)\s+ORDER BY inventory_balance_id\s+FOR UPDATE/);
    expect(values[1]).toEqual([[91n, 10n]]);
  });
});
