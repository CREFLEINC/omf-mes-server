/**
 * 사용 중지하거나 삭제한 위치와 재고 — 두 위치는 고르는 화면에 없다. 거기 재고가 서면 위치 이동으로도 꺼내지 못한다.
 * 위치 삭제는 행을 남기고 표시만 한다(#1586).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService, PostingInput } from '../src/core/inventory-posting';
import { LocationService } from '../src/mdm/logistics/location.service';
import { LocationStructureService } from '../src/mdm/logistics/location-structure.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const DAY = '2026-12-01';
const locked = (message: unknown) => ({ response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED', message })] } });
const CLOSED = locked('사용 중지되거나 삭제된 위치에는 재고를 둘 수 없습니다 — 다른 위치를 고릅니다.');
const STOCKED = locked(expect.stringContaining('재고가 있는 위치'));
const IN_USE = locked(expect.stringContaining('입고 위치'));
const WAYS = ['사용 중지', '삭제'] as const;

describe('사용 중지하거나 삭제한 위치와 재고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  let locations: LocationStructureService;
  let fx: FinalCloseFixture;
  let serial = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    posting = app.get(InventoryPostingService);
    locations = app.get(LocationStructureService);
    fx = new FinalCloseFixture(app, prisma, 'DLS');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 구역 하나와 그 밑의 랙 둘. */
  async function branch() {
    serial += 1;
    const make = (code: string, level: string, parent: bigint | null) => prisma.location.create({
      data: { warehouse_id: fx.ids.g, parent_location_id: parent, location_level_code: level, location_code: code, location_name: code },
    });
    const zone = await make(`DLS-${fx.run}-Z${serial}`, 'ZONE', null);
    const rack = await make(`${zone.location_code}-R1`, 'RACK', zone.location_id);
    const sibling = await make(`${zone.location_code}-R2`, 'RACK', zone.location_id);
    return { zone: zone.location_id, rack: rack.location_id, sibling: sibling.location_id };
  }

  const close = async (way: (typeof WAYS)[number], id: bigint) => {
    if (way === '삭제') return locations.remove(Number(id));
    const row = await prisma.location.findUniqueOrThrow({ where: { location_id: id }, select: { version_no: true } });
    await app.get(LocationService).setActive(Number(id), row.version_no, false);
  };
  const stateOf = async (id: bigint) => prisma.location.findUniqueOrThrow({ where: { location_id: id }, select: { is_deleted: true, is_active: true } });
  const onHand = async (id: bigint) => Number((await prisma.inventory_balance.aggregate({ where: { location_id: id }, _sum: { on_hand_qty: true } }))._sum.on_hand_qty ?? 0);

  async function movement(locationId: bigint, way: 'from' | 'to', lot?: { lotId: bigint; itemId: bigint }): Promise<PostingInput> {
    serial += 1;
    const used = lot ?? await fx.materialLot('A', 10);
    const no = `DLS-${fx.run}-${serial}`;
    return {
      businessDate: DAY, occurredAt: new Date(`${DAY}T01:00:00.000Z`), transactionTypeCode: way === 'to' ? 'GOODS_RECEIPT' : 'GOODS_ISSUE', transactionNo: no,
      statusCode: 'POSTED', plantId: Number(fx.wip.ids.plant), sourceDocumentTypeCode: 'E2E_DLS', sourceDocumentId: serial, idempotencyKey: no,
      lines: [{
        itemId: Number(used.itemId), lotId: Number(used.lotId), qty: 10, uomId: Number(fx.uom), ownershipTypeCode: 'OWNED',
        [way]: { warehouseId: Number(fx.ids.g), locationId: Number(locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    };
  }
  const post = (input: PostingInput) => prisma.$transaction((tx) => posting.post(tx, input));

  it.each(WAYS)('%s한 위치로는 재고가 들어가지 않는다 — 한 건씩도 묶음도 400, 원장도 남지 않는다', async (way) => {
    const { rack } = await branch();
    await close(way, rack);

    const one = await movement(rack, 'to');
    await expect(post(one)).rejects.toMatchObject(CLOSED);
    const many = [await movement(rack, 'to'), await movement(rack, 'to')];
    await expect(prisma.$transaction((tx) => posting.postMany(tx, many))).rejects.toMatchObject(CLOSED);

    expect(await onHand(rack)).toBe(0);
    expect(await prisma.inventory_transaction.count({ where: { idempotency_key: { in: [one, ...many].map((input) => input.idempotencyKey) } } })).toBe(0);
  });

  it('위치를 닫는 일이 커밋되기 직전에 들어온 입고도 막는다', async () => {
    const { rack } = await branch();
    const input = await movement(rack, 'to');
    let receipt: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE inventory.inventory_balance IN SHARE ROW EXCLUSIVE MODE`;
      receipt = post(input).then(() => 'POSTED', (error: unknown) => error);
      await waitForBalanceLock();
      await tx.location.update({ where: { location_id: rack }, data: { is_active: false } });
    }, { timeout: 15_000 });

    expect(await receipt).toMatchObject(CLOSED);
    expect(await onHand(rack)).toBe(0);
  });

  it.each(WAYS)('입고가 커밋되기 직전이면 그 위치를 %s할 수 없다', async (way) => {
    const { rack } = await branch();
    const input = await movement(rack, 'to');
    let closing: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await posting.post(tx, input);
      closing = close(way, rack).then(() => 'CLOSED', (error: unknown) => error);
      await waitForBalanceLock();
    }, { timeout: 15_000 });

    expect(await closing).toMatchObject(STOCKED);
    expect(await stateOf(rack)).toEqual({ is_deleted: false, is_active: true });
  });

  it.each(WAYS)('위치를 비우고 %s한 뒤 그 출고를 되돌리면, 재고가 돌아온 위치와 그 상위가 다시 켜진다', async (way) => {
    const { zone, rack, sibling } = await branch();
    const lot = await fx.materialLot('A', 10);
    await post(await movement(rack, 'to', lot));
    const issue = await post(await movement(rack, 'from', lot));
    await close(way, zone);
    const closed = { is_deleted: way === '삭제', is_active: false };
    expect(await stateOf(rack)).toEqual(closed);

    await prisma.$transaction((tx) => posting.reverse(tx, {
      inventoryTransactionId: issue.inventoryTransactionId, businessDate: DAY, occurredAt: new Date(`${DAY}T02:00:00.000Z`),
    }));

    expect(await onHand(rack)).toBe(10);
    for (const id of [rack, zone]) expect(await stateOf(id)).toEqual({ is_deleted: false, is_active: true });
    expect(await stateOf(sibling)).toEqual(closed);
  });

  it.each(WAYS)('라인이나 끝나지 않은 작업지시의 입고 위치는 %s하지 않는다 — 작업지시가 끝나면 한다', async (way) => {
    const { zone, rack } = await branch();
    const workOrder = await fx.wip.plannedWorkOrder('x_10', 10);
    for (const column of ['default_fg_location_id', 'in_process_location_id']) {
      await prisma.work_order.update({ where: { work_order_id: workOrder }, data: { default_fg_location_id: null, [column]: rack } });
      await expect(close(way, zone)).rejects.toMatchObject(IN_USE);
    }
    await prisma.work_order.update({ where: { work_order_id: workOrder }, data: { status_code: 'CANCELLED' } });

    const line = await prisma.production_line.findFirstOrThrow({ where: { plant_id: fx.wip.ids.plant } });
    await prisma.production_line.update({ where: { production_line_id: line.production_line_id }, data: { default_scrap_location_id: rack } });
    await expect(close(way, zone)).rejects.toMatchObject(IN_USE);
    await prisma.production_line.update({ where: { production_line_id: line.production_line_id }, data: { default_scrap_location_id: line.default_scrap_location_id } });

    await close(way, zone);
    expect((await stateOf(rack)).is_active).toBe(false);
  });

  async function waitForBalanceLock(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_locks l
         WHERE NOT l.granted AND l.relation = 'inventory.inventory_balance'::regclass
           AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      if (row.waiting > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('입고가 재고 잠금을 기다리지 않았다');
  }
});
