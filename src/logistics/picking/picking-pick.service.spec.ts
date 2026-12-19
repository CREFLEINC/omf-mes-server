import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { InventoryPostingService, PickMove } from '../../core/inventory-posting';
import { PrismaService } from '../../prisma/prisma.service';
import { PickingLinePick, PickingPickService } from './picking-pick.service';
import { PickingQueryService } from './picking-query.service';

const ORDER = 500;
const LINE = 900;
const LOT = 40n;
const ITEM = 30n;
const LOC = 20n;
const WH = 10n;
const DAY = '2026-05-04';
const AT = '2026-05-04T02:00:00.000Z';

type Row = Record<string, unknown>;

const balanceRow = (over: Row = {}): Row => ({
  legalEntityId: 1n,
  businessUnitId: 2n,
  plantId: 3n,
  warehouseId: WH,
  locationId: LOC,
  itemId: ITEM,
  lotKey: LOT,
  lotId: LOT,
  quality_status_code: 'NORMAL',
  inventory_status_code: 'AVAILABLE',
  ownership_type_code: 'OWNED',
  owner_partner_id: null,
  on_hand_qty: new Prisma.Decimal(100),
  available_qty: new Prisma.Decimal(100),
  ...over,
});

interface Seed {
  line?: Row | undefined;
  balances?: Row[];
  /** 등록이 아닌 출고 라인이 걸려 있나 — R-14 의 축이다. */
  issuedLine?: boolean;
  held?: boolean;
  blocked?: boolean;
  auditFails?: boolean;
  scannedItem?: bigint;
  locations?: bigint[];
  reserved?: boolean;
}

function fake(seed: Seed = {}) {
  const picks: PickMove[][] = [];
  const updates: Row[] = [];
  const issuedWhere: Row[] = [];
  const audits: string[] = [];
  let committed = false;

  const line: Row | undefined =
    seed.line === undefined
      ? {
          picking_line_id: BigInt(LINE),
          item_id: ITEM,
          lot_id: LOT,
          location_id: LOC,
          planned_qty: new Prisma.Decimal(10),
          picked_qty: new Prisma.Decimal(0),
          inventory_reservation_id: seed.reserved ? 1n : null,
          version_no: 1,
          warehouse_id: WH,
        }
      : seed.line;

  const tx: Row = {
    worker: { findFirst: async () => ({ worker_id: 8n }) },
    terminal: { findFirst: async () => ({ terminal_id: 4n }) },
    audit_event: { create: async () => {
      audits.push('create');
      if (seed.auditFails) throw new Error('audit unavailable');
      return {};
    } },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      // 잔액 잠금과 라인 잠금이 같은 문으로 오므로 표 이름으로 가른다.
      if (sql.includes('inventory_balance')) return seed.balances ?? [balanceRow()];
      return line === undefined ? [] : [{ order_status_code: 'REGISTERED', ...line }];
    },
    goods_issue_line: {
      findFirst: async (args: Row) => {
        issuedWhere.push(args.where as Row);
        return seed.issuedLine === true ? { goods_issue_line_id: 1n } : null;
      },
    },
    lot_hold: {
      findFirst: async () => (seed.held === true ? { lot_hold_id: 1n } : null),
    },
    lot: { findUniqueOrThrow: async () => ({ status_code: 'NORMAL' }), findUnique: async () => ({ item_id: seed.scannedItem ?? ITEM, uom_id: 1n }) },
    inventory_balance: { findMany: async () => (seed.locations ?? [LOC]).map(location_id => ({ location_id })) },
    judgment_type_control: {
      findFirst: async () => (seed.blocked === true ? { code_value_id: 1n } : null),
    },
    warehouse: {
      findUniqueOrThrow: async () => ({
        business_unit_id: 2n,
        plant_id: 3n,
        plant: { legal_entity_id: 1n },
      }),
    },
    picking_line: {
      update: async (args: Row) => void updates.push(args),
      findUniqueOrThrow: async () => ({ ...line, picking_order_id: BigInt(ORDER), uom_id: 1n, status_code: 'REGISTERED', material_issue_request_line_id: 12n }),
      aggregate: async () => ({ _max: { line_no: 3 } }),
      create: async (args: Row) => { updates.push(args); return { picking_line_id: 901n }; },
    },
    picking_order: { findUnique: async () => ({ whole_lot: false }) },
  };

  const prisma = {
    $transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      const result = await work(tx as unknown as Prisma.TransactionClient);
      committed = true;
      return result;
    },
  } as unknown as PrismaService;

  const posting = {
    pick: async (_tx: Prisma.TransactionClient, moves: PickMove[]) => void picks.push(moves),
  } as unknown as InventoryPostingService;

  const queries = {
    get: async () => ({ pickingOrder: {}, lines: [{ pickingLineId: LINE, pickedQty: 7 }] }),
  } as unknown as PickingQueryService;

  return { service: new PickingPickService(prisma, posting, queries), picks, updates, issuedWhere,
    audits, committed: () => committed };
}

const body = (over: Partial<PickingLinePick> = {}): PickingLinePick => ({
  pickedQty: 7,
  businessDate: DAY,
  occurredAt: AT,
  ...over,
});

const context = { workerNo: 'W-001', appUserId: 1 };

/** 던진 `ContractException` 을 집어 온다 — 상태와 코드를 둘 다 봐야 한다. */
const thrown = (run: () => Promise<unknown>): Promise<ContractException> =>
  run().then(
    () => {
      throw new Error('예외가 나지 않았다');
    },
    (error: ContractException) => error,
  );

const codeOf = (error: ContractException): string =>
  (error.getResponse() as { errors: { code: string; field?: string }[] }).errors[0].code;

describe('라인 피킹 :pick', () => {
  it('계정 없는 단말 피킹은 작업자 감사가 같은 트랜잭션에서 성공해야 커밋한다', async () => {
    const actor = { workerId: 8n, terminalAudit: { workerId: 8n, workerNo: 'W-001',
      terminalId: 4n, plantId: 3n, correlationId: 'pick-1',
      operationKey: 'POST /logistics/picking-orders/{pickingOrderId}/lines/{pickingLineId}:pick' } };
    const ok = fake();
    await ok.service.pick(ORDER, LINE, body(), { workerNo: 'W-001', actor });
    expect(ok.updates[0].data).toMatchObject({ updated_by: null });
    expect(ok.audits).toEqual(['create']);
    expect(ok.committed()).toBe(true);
    const fail = fake({ auditFails: true });
    await expect(fail.service.pick(ORDER, LINE, body(), { workerNo: 'W-001', actor }))
      .rejects.toThrow('audit unavailable');
    expect(fail.committed()).toBe(false);
  });
  it('blocks_picking 행이 없으면 통과한다(오늘의 데이터)', async () => {
    const { service, picks, updates } = fake();

    const view = await service.pick(ORDER, LINE, body(), context);

    expect(view).toMatchObject({ pickingLineId: LINE });
    // 통제표가 0행이라 ⑤ⓑ 는 아무것도 안 막는다 — 코어까지 그대로 간다.
    expect(picks[0][0]).toMatchObject({
      delta: new Prisma.Decimal(7),
      inventoryReservationId: null,
      field: 'pickedQty',
    });
    // ⚠ `lotKey` 가 아니라 실제 `lot_id` 를 넘긴다(R-3).
    expect(picks[0][0].dimension).toMatchObject({ lotId: LOT, itemId: ITEM, locationId: LOC });
    // 대체다 — 누계가 아니라 본문 값 그대로 넣는다(§6-4).
    expect(updates[0]).toMatchObject({
      data: expect.objectContaining({ picked_qty: new Prisma.Decimal(7) }),
    });
  });

  it('Δ 가 0 이면 코어를 부르지 않는다', async () => {
    const { service, picks, updates } = fake({
      line: {
        picking_line_id: BigInt(LINE),
        item_id: ITEM,
        lot_id: LOT,
        location_id: LOC,
        planned_qty: new Prisma.Decimal(10),
        picked_qty: new Prisma.Decimal(7),
        inventory_reservation_id: null,
        version_no: 1,
        warehouse_id: WH,
      },
    });

    await service.pick(ORDER, LINE, body(), context);

    expect(picks).toEqual([]);
    // 라인 UPDATE 는 돈다 — 같은 값을 다시 눌러도 `updated_by` 는 남는다.
    expect(updates).toHaveLength(1);
  });

  it('pickedQty 가 planned 를 넘으면 400 RANGE', async () => {
    const { service, picks } = fake();

    const error = await thrown(() => service.pick(ORDER, LINE, body({ pickedQty: 11 }), context));

    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(codeOf(error)).toBe('RANGE');
    expect(picks).toEqual([]);
  });

  it('pickedQty 가 0 이면 400 RANGE', async () => {
    const { service } = fake();

    // 계약 `exclusiveMinimum: 0` — 0 으로 «지울» 수 없다(알려둘 것 ⓜ).
    const error = await thrown(() => service.pick(ORDER, LINE, body({ pickedQty: 0 }), context));

    expect(codeOf(error)).toBe('RANGE');
  });

  it('다른 품목의 LOT이면 400 INVALID', async () => {
    const { service } = fake({ scannedItem: 999n });

    const error = await thrown(() => service.pick(ORDER, LINE, body({ lotId: 99 }), context));

    expect(codeOf(error)).toBe('INVALID');
    expect(
      (error.getResponse() as { errors: { field?: string }[] }).errors[0].field,
    ).toBe('lotId');
  });

  it('같은 품목의 다른 LOT이면 실제 LOT·위치로 피킹하고 라인을 바꾼다', async () => {
    const { service, picks, updates } = fake({ locations: [21n], balances: [balanceRow({ lotId: 99n, locationId: 21n })] });
    await service.pick(ORDER, LINE, body({ lotId: 99 }), context);
    expect(picks[0][0].dimension).toMatchObject({ lotId: 99n, locationId: 21n });
    expect(updates[0]).toMatchObject({ data: { lot_id: 99n, location_id: 21n, picked_qty: new Prisma.Decimal(7) } });
  });

  it('일부를 이미 집었으면 기존 LOT은 보존하고 새 LOT에는 증가분만 반영한다', async () => {
    const { service, picks, updates } = fake({ line: {
      picking_line_id: BigInt(LINE), item_id: ITEM, lot_id: LOT, location_id: LOC,
      planned_qty: new Prisma.Decimal(10), picked_qty: new Prisma.Decimal(4),
      inventory_reservation_id: null, version_no: 1, warehouse_id: WH,
    }, balances: [balanceRow({ lotId: 99n })] });
    await service.pick(ORDER, LINE, body({ pickedQty: 7, lotId: 99 }), context);
    expect(picks[0][0]).toMatchObject({ dimension: { lotId: 99n }, delta: new Prisma.Decimal(3) });
    expect(updates[0]).toMatchObject({ where: { picking_line_id: 900n }, data: { planned_qty: new Prisma.Decimal(4) } });
    expect(updates[1]).toMatchObject({ data: { lot_id: 99n, planned_qty: new Prisma.Decimal(6), material_issue_request_line_id: 12n } });
    expect(updates[2]).toMatchObject({ where: { picking_line_id: 901n }, data: { picked_qty: new Prisma.Decimal(3) } });
  });

  it.each([{ locations: [] }, { reserved: true }, { held: true }, { blocked: true }])('다른 LOT도 재고·예약·보류·피킹 금지 검사를 통과해야 한다: %j', async (seed) => {
    const { service, picks } = fake(seed);
    await expect(service.pick(ORDER, LINE, body({ lotId: 99 }), context)).rejects.toBeInstanceOf(ContractException);
    expect(picks).toEqual([]);
  });

  it('미해제 lot_hold 면 400 STATE_LOCKED', async () => {
    const { service, picks } = fake({ held: true });

    const error = await thrown(() => service.pick(ORDER, LINE, body(), context));

    expect(codeOf(error)).toBe('STATE_LOCKED');
    expect(picks).toEqual([]);
  });

  it('부분 출고 뒤에는 남은 피킹을 추가하고 기존 피킹 수량의 감액은 막는다', async () => {
    const base = {
      picking_line_id: BigInt(LINE), item_id: ITEM, lot_id: LOT, location_id: LOC,
      planned_qty: new Prisma.Decimal(10), picked_qty: new Prisma.Decimal(5),
      inventory_reservation_id: null, version_no: 1, warehouse_id: WH,
    };
    const { service, picks, issuedWhere } = fake({ line: base, issuedLine: true });
    await service.pick(ORDER, LINE, body({ pickedQty: 7 }), context);
    expect(picks).toHaveLength(1);
    const error = await thrown(() => service.pick(ORDER, LINE, body({ pickedQty: 4 }), context));
    expect(codeOf(error)).toBe('STATE_LOCKED');
    expect(picks).toHaveLength(1);
    expect(issuedWhere[0]).toEqual({
      picking_line_id: LINE,
      goods_issue: { status_code: { not: 'REGISTERED' } },
    });
  });

  it('X-Worker-No 가 없으면 400 REQUIRED', async () => {
    const { service, picks } = fake();

    for (const workerNo of [undefined, '  ']) {
      const error = await thrown(() => service.pick(ORDER, LINE, body(), { workerNo, appUserId: 1 }));
      expect(codeOf(error)).toBe('REQUIRED');
      expect(
        (error.getResponse() as { errors: { field?: string }[] }).errors[0].field,
      ).toBe('X-Worker-No');
    }
    // ⛔ 조회조차 하지 않는다 — 저장하지 않는 값이다(§6-7).
    expect(picks).toEqual([]);
  });

  it('재고 이동이 남긴 보유 0 IN_TRANSIT 행은 빼고 AVAILABLE 행에서 피킹한다(#233)', async () => {
    const empty = { inventory_status_code: 'IN_TRANSIT', on_hand_qty: new Prisma.Decimal(0), available_qty: new Prisma.Decimal(0) };
    const { service, picks } = fake({ balances: [balanceRow(empty), balanceRow()] });

    await service.pick(ORDER, LINE, body(), context);

    expect(picks).toHaveLength(1);
    expect(picks[0][0].dimension.inventoryStatusCode).toBe('AVAILABLE');
  });

  it('잔액 차원이 2행이면 400 INVALID', async () => {
    const { service, picks } = fake({
      balances: [balanceRow(), balanceRow({ quality_status_code: 'HOLD' })],
    });

    const error = await thrown(() => service.pick(ORDER, LINE, body(), context));

    // 출고(`issue-posting.ts:126-129`)와 «같은 문장·같은 코드»다(문의 031 · R-16).
    expect(codeOf(error)).toBe('INVALID');
    expect(
      (error.getResponse() as { errors: { message: string }[] }).errors[0].message,
    ).toBe('재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.');
    expect(picks).toEqual([]);
  });
});
