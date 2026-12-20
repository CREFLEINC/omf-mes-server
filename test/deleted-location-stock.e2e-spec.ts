/**
 * 삭제한 위치와 재고 — 위치 삭제는 행을 남기고 표시만 한다(#1586). 삭제한 위치는 목록에 없고 다시 켤 수도 없어, 거기 재고가 서면 꺼낼 길이 없다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService, PostingInput } from '../src/core/inventory-posting';
import { LocationStructureService } from '../src/mdm/logistics/location-structure.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const DAY = '2026-12-01';
const DELETED = { response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED', message: '삭제된 위치에는 재고를 둘 수 없습니다 — 다른 위치를 고릅니다.' })] } };
const IN_USE = { response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED', message: expect.stringContaining('기본 입고 위치') })] } };

describe('삭제한 위치와 재고 (e2e)', () => {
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

  it('삭제한 위치로는 재고가 들어가지 않는다 — 한 건씩도 묶음도 400, 원장도 남지 않는다', async () => {
    const { rack } = await branch();
    await locations.remove(Number(rack));

    const one = await movement(rack, 'to');
    await expect(post(one)).rejects.toMatchObject(DELETED);
    const many = [await movement(rack, 'to'), await movement(rack, 'to')];
    await expect(prisma.$transaction((tx) => posting.postMany(tx, many))).rejects.toMatchObject(DELETED);

    expect(await onHand(rack)).toBe(0);
    expect(await prisma.inventory_transaction.count({ where: { idempotency_key: { in: [one, ...many].map((input) => input.idempotencyKey) } } })).toBe(0);
  });

  it('위치 삭제가 커밋되기 직전에 들어온 입고도 막는다', async () => {
    const { rack } = await branch();
    const input = await movement(rack, 'to');
    let receipt: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE inventory.inventory_balance IN SHARE ROW EXCLUSIVE MODE`;
      receipt = post(input).then(() => 'POSTED', (error: unknown) => error);
      await waitForBalanceLock();
      await tx.location.update({ where: { location_id: rack }, data: { is_deleted: true, is_active: false } });
    }, { timeout: 15_000 });

    expect(await receipt).toMatchObject(DELETED);
    expect(await onHand(rack)).toBe(0);
  });

  it('위치를 비우고 지운 뒤 그 출고를 되돌리면, 재고가 돌아온 위치와 그 상위가 다시 살아난다', async () => {
    const { zone, rack, sibling } = await branch();
    const lot = await fx.materialLot('A', 10);
    await post(await movement(rack, 'to', lot));
    const issue = await post(await movement(rack, 'from', lot));
    await locations.remove(Number(zone));
    expect(await stateOf(rack)).toEqual({ is_deleted: true, is_active: false });

    await prisma.$transaction((tx) => posting.reverse(tx, {
      inventoryTransactionId: issue.inventoryTransactionId, businessDate: DAY, occurredAt: new Date(`${DAY}T02:00:00.000Z`),
    }));

    expect(await onHand(rack)).toBe(10);
    for (const id of [rack, zone]) expect(await stateOf(id)).toEqual({ is_deleted: false, is_active: true });
    expect(await stateOf(sibling)).toEqual({ is_deleted: true, is_active: false });
  });

  it('라인이나 끝나지 않은 작업지시의 기본 입고 위치는 지우지 않는다 — 작업지시가 끝나면 지운다', async () => {
    const { zone, rack } = await branch();
    const workOrder = await fx.wip.plannedWorkOrder('x_10', 10);
    await prisma.work_order.update({ where: { work_order_id: workOrder }, data: { default_fg_location_id: rack } });
    await expect(locations.remove(Number(zone))).rejects.toMatchObject(IN_USE);
    await prisma.work_order.update({ where: { work_order_id: workOrder }, data: { status_code: 'CANCELLED' } });

    const line = await prisma.production_line.findFirstOrThrow({ where: { plant_id: fx.wip.ids.plant } });
    await prisma.production_line.update({ where: { production_line_id: line.production_line_id }, data: { default_scrap_location_id: rack } });
    await expect(locations.remove(Number(zone))).rejects.toMatchObject(IN_USE);
    await prisma.production_line.update({ where: { production_line_id: line.production_line_id }, data: { default_scrap_location_id: line.default_scrap_location_id } });

    await locations.remove(Number(zone));
    expect(await stateOf(rack)).toEqual({ is_deleted: true, is_active: false });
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
