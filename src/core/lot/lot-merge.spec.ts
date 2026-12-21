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
  const setup = (opts: {
    parentLotId?: bigint | null; lifecycle?: string | null; relation?: boolean; rows?: ReturnType<typeof row>[]; alreadyPosted?: boolean;
  } = {}) => {
    const sql: string[] = [];
    const values: unknown[][] = [];
    const rows = opts.rows ?? [row({ lot_id: 10n, on_hand_qty: D(975) }), row()];
    const client = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
        sql.push(strings.join('?'));
        values.push(args);
        return strings.join('?').includes('inventory_balance') ? rows : [];
      }),
      lot: {
        findUniqueOrThrow: jest.fn(async ({ where }: { where: { lot_id: bigint } }) => where.lot_id === 91n
          ? { lot_id: 91n, parent_lot_id: opts.parentLotId === undefined ? 10n : opts.parentLotId, lifecycle_status_code: opts.lifecycle ?? null, plant_id: 3n }
          : { lot_no: PARENT_NO }),
        update: jest.fn(),
      },
      lot_relation: { findFirst: jest.fn().mockResolvedValue(opts.relation === false ? null : { lot_relation_id: 5n }) },
      lot_lifecycle_history: { create: jest.fn() },
    };
    const posting = {
      post: jest.fn().mockResolvedValue({ inventoryTransactionId: 77n, businessDate: '2026-12-21', alreadyPosted: opts.alreadyPosted ?? false }),
    };
    return { client, tx: client as unknown as Prisma.TransactionClient, posting, svc: posting as unknown as InventoryPostingService, sql, values };
  };
  const input = {
    childLotId: 91n, businessDate: '2026-12-21', occurredAt: new Date('2026-12-21T02:00:00Z'),
    sourceDocumentTypeCode: 'PICKING_LINE', sourceDocumentId: 55n, transactionNo: 'PK-0001-L1-M1', createdBy: 9,
  };
  const at = { warehouseId: 2, locationId: 30, qualityStatusCode: 'PASS', inventoryStatusCode: 'AVAILABLE' };

  it('봉지 재고를 같은 위치·품질·재고 상태·소유 그대로 상자 LOT 으로 옮기는 원장 한 건을 쓴다', async () => {
    const { tx, svc, posting } = setup();
    const result = await mergeSplitLotWithin(tx, svc, input);
    expect(result.parentLotId).toBe(10n);
    expect(result.qty.toNumber()).toBe(25);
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
    const result = await mergeSplitLotWithin(tx, svc, input);
    expect(result.qty.toNumber()).toBe(40);
    const lines = posting.post.mock.calls[0][1].lines as Record<string, unknown>[];
    expect(lines).toHaveLength(4);
    expect(lines[2]).toEqual({ itemId: 7, qty: 15, uomId: 1, ownershipTypeCode: 'OWN', ownerPartnerId: 4, lotId: 91, from: { ...at, locationId: 31 } });
    expect(lines[3]).toEqual({ itemId: 7, qty: 15, uomId: 1, ownershipTypeCode: 'OWN', ownerPartnerId: 4, lotId: 10, to: { ...at, locationId: 31 } });
  });

  it.each([null, 'ACTIVE'])('봉지 생애를 폐번으로 바꾸고 L7 이력을 남긴다 — 생애가 %s 여도', async (lifecycle) => {
    const { tx, svc, client } = setup({ lifecycle });
    await mergeSplitLotWithin(tx, svc, input);
    expect(client.lot.update).toHaveBeenCalledWith({
      where: { lot_id: 91n },
      data: expect.objectContaining({ lifecycle_status_code: 'VOIDED', version_no: { increment: 1 } }),
    });
    expect(client.lot_lifecycle_history.create).toHaveBeenCalledWith({ data: {
      lot_id: 91n, from_lifecycle_status_code: lifecycle, to_lifecycle_status_code: 'VOIDED', transition_code: 'L7',
      source_document_type_code: 'PICKING_LINE', source_document_id: 55n, changed_at: input.occurredAt,
    } });
  });

  it('분할 계보와 상자 처음 수량은 건드리지 않는다', async () => {
    const { tx, svc, client } = setup();
    await mergeSplitLotWithin(tx, svc, input);
    expect(client.lot.update).toHaveBeenCalledTimes(1);
    expect(client.lot.update.mock.calls[0][0].where).toEqual({ lot_id: 91n });
    expect(client.lot.update.mock.calls[0][0].data).not.toHaveProperty('initial_qty');
    expect(Object.keys(client.lot_relation)).toEqual(['findFirst']);
  });

  it.each([
    ['부모가 없음', { parentLotId: null }],
    ['SPLIT 계보가 없음', { relation: false }],
  ])('분할 자식이 아니면 던진다 — %s', async (_name, opts) => {
    const { tx, svc, posting } = setup(opts);
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('분할 자식이 아니다');
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('이미 폐번이면 던진다', async () => {
    const { tx, svc, posting, client } = setup({ lifecycle: 'VOIDED' });
    await expect(mergeSplitLotWithin(tx, svc, input)).rejects.toThrow('되돌릴 수 없는 생애');
    expect(posting.post).not.toHaveBeenCalled();
    expect(client.lot.update).not.toHaveBeenCalled();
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
    expect(client.lot.update).not.toHaveBeenCalled();
    expect(client.lot_lifecycle_history.create).not.toHaveBeenCalled();
  });

  it('분할과 같은 번호 가족 자물쇠를 잡은 뒤 두 LOT 의 잔액 행을 한 문장·id 순으로 잠근다', async () => {
    const { tx, svc, sql, values } = setup();
    await mergeSplitLotWithin(tx, svc, input);
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain('pg_advisory_xact_lock');
    expect(values[0][0]).toEqual([`lot-split:${splitLotNoFamily(PARENT_NO).lockKey}`]);
    expect(sql[1]).toMatch(/lot_id IN \(\?, \?\)\s+ORDER BY inventory_balance_id\s+FOR UPDATE/);
    expect(values[1]).toEqual([91n, 10n]);
  });
});
