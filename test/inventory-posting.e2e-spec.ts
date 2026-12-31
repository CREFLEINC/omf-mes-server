/**
 * 실제 PostgreSQL 에 대고 돈다. 재고 이동은 **DB 상태가 곧 동작**이고, 음수 방어·불변성은
 * 트리거가 집행한다 — 흉내로는 「맞다」를 말할 수 없다.
 */
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';

import { ContractException } from '../src/common/errors';
import { BalanceDimension, InventoryPostingModule, InventoryPostingService } from '../src/core/inventory-posting';
import { PostingEndpoint, PostingInput } from '../src/core/inventory-posting/posting.types';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'POST-E2E';

describe('재고 posting (실 DB)', () => {
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  let itemId: number;
  let uomId: number;
  let plantId: number;
  let businessUnitId: bigint;
  let hereA: PostingEndpoint;
  let hereB: PostingEndpoint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
        PrismaModule,
        InventoryPostingModule,
      ],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    posting = moduleRef.get(InventoryPostingService);

    await cleanup();

    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '검사법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '검사사업부',
      },
    });
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '검사공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    plantId = Number(plant.plant_id);
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-IT`,
        item_name: '검사품목',
        item_type_code: 'RAW_MATERIAL',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
        negative_stock_allowed: false,
      },
    });
    itemId = Number(item.item_id);

    businessUnitId = unit.business_unit_id;
    hereA = await makeEndpoint(unit.business_unit_id, plant.plant_id, 'A', 'NORMAL');
    hereB = await makeEndpoint(unit.business_unit_id, plant.plant_id, 'B', 'NORMAL');
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function makeEndpoint(
    businessUnitId: bigint,
    plantIdValue: bigint,
    suffix: string,
    quality: string,
  ): Promise<PostingEndpoint> {
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plantIdValue,
        business_unit_id: businessUnitId,
        warehouse_code: `${PREFIX}-WH${suffix}`,
        warehouse_name: `검사창고${suffix}`,
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    const location = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-LOC${suffix}`,
        location_name: `검사위치${suffix}`,
        location_type_code: 'BIN',
      },
    });
    return {
      warehouseId: Number(warehouse.warehouse_id),
      locationId: Number(location.location_id),
      qualityStatusCode: quality,
      inventoryStatusCode: 'AVAILABLE',
    };
  }

  async function cleanup(): Promise<void> {
    await prisma.$executeRawUnsafe(`
      DELETE FROM inventory.inventory_balance
       WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`,
    );
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    );
  }

  let sequence = 0;
  function input(overrides: Partial<PostingInput> = {}): PostingInput {
    sequence += 1;
    return {
      businessDate: '2026-09-02',
      occurredAt: new Date('2026-09-02T01:00:00Z'),
      transactionTypeCode: 'MOVE',
      transactionNo: `${PREFIX}-${sequence}`,
      statusCode: 'POSTED',
      plantId,
      sourceDocumentTypeCode: 'STOCK_TRANSFER',
      sourceDocumentId: 1,
      idempotencyKey: `${PREFIX}-key-${sequence}`,
      lines: [{ itemId, qty: 10, uomId, to: hereA, ownershipTypeCode: 'OWNED' }],
      ...overrides,
    };
  }

  async function onHand(endpoint: PostingEndpoint, quality = 'NORMAL'): Promise<number> {
    const row = await prisma.inventory_balance.findFirst({
      where: {
        item_id: itemId,
        warehouse_id: endpoint.warehouseId,
        location_id: endpoint.locationId,
        quality_status_code: quality,
      },
      select: { on_hand_qty: true },
    });
    return row ? Number(row.on_hand_qty) : 0;
  }

  const run = (value: PostingInput) => prisma.$transaction((tx) => posting.post(tx, value));

  /** 그 위치 밑에 켜진 하위 하나 — 검사가 끝나면 지운다(다른 검사는 맨 아래 위치를 쓴다). */
  async function childOf(endpoint: PostingEndpoint): Promise<bigint> {
    const row = await prisma.location.create({
      data: {
        warehouse_id: endpoint.warehouseId,
        parent_location_id: endpoint.locationId,
        location_code: `${PREFIX}-CHILD-${endpoint.locationId}`,
        location_name: '하위',
      },
    });
    return row.location_id;
  }

  it('원장에 헤더와 라인을 남긴다', async () => {
    const result = await run(input());

    const header = await prisma.inventory_transaction.findFirstOrThrow({
      where: { inventory_transaction_id: result.inventoryTransactionId },
      include: { inventory_transaction_line: true },
    });
    expect(header.inventory_transaction_line).toHaveLength(1);
    expect(header.inventory_transaction_line[0].line_no).toBe(1);
  });

  it('to 만 있으면 그 차원의 on_hand 가 는다 — 입고', async () => {
    const before = await onHand(hereA);

    await run(input());

    expect(await onHand(hereA)).toBe(before + 10);
  });

  it('from 만 있으면 준다 — 출고', async () => {
    await run(input());
    const before = await onHand(hereA);

    await run(input({ lines: [{ itemId, qty: 4, uomId, from: hereA, ownershipTypeCode: 'OWNED' }] }));

    expect(await onHand(hereA)).toBe(before - 4);
  });

  it('둘 다 있으면 옮긴다 — 이동', async () => {
    await run(input());
    const fromBefore = await onHand(hereA);
    const toBefore = await onHand(hereB);

    await run(
      input({ lines: [{ itemId, qty: 3, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] }),
    );

    expect(await onHand(hereA)).toBe(fromBefore - 3);
    expect(await onHand(hereB)).toBe(toBefore + 3);
  });

  it('품질 상태만 다르면 같은 자리 안에서 옮긴다 — 판정 전이', async () => {
    await run(input());
    const normalBefore = await onHand(hereA, 'NORMAL');
    const held = { ...hereA, qualityStatusCode: 'INSPECTION_PENDING' };

    await run(input({ lines: [{ itemId, qty: 2, uomId, from: hereA, to: held, ownershipTypeCode: 'OWNED' }] }));

    expect(await onHand(hereA, 'NORMAL')).toBe(normalBefore - 2);
    expect(await onHand(hereA, 'INSPECTION_PENDING')).toBe(2);
  });

  it('⛔ 켜진 하위가 있는 위치로는 재고가 들어오지 않는다 — 400 STATE_LOCKED · 이동도 입고도', async () => {
    await run(input());
    const child = await childOf(hereB);
    try {
      const moving = input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] });
      await expect(run(moving)).rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'STATE_LOCKED' })] });
      await expect(run(input({ lines: [{ itemId, qty: 1, uomId, to: hereB, ownershipTypeCode: 'OWNED' }] })))
        .rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'STATE_LOCKED' })] });

      await prisma.location.update({ where: { location_id: child }, data: { is_active: false } });
      await run(input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] }));
    } finally {
      await prisma.location.delete({ where: { location_id: child } });
    }
  });

  // 피처 009(omf-all-around#294 · 2026-11-18 결정) — 품목 지정은 안내다. 「지정 품목만 받기」(item_restricted)를 켠 위치만 막는다.
  it('FR-017b Q25 지정 품목이 있어도 「지정 품목만 받기」가 꺼진 위치는 다른 품목을 받는다', async () => {
    await run(input());
    const other = await prisma.item.create({
      data: { item_code: `${PREFIX}-IT2`, item_name: '다른품목', item_type_code: 'RAW_MATERIAL', base_uom_id: uomId },
    });
    await prisma.location_item.create({ data: { location_id: hereB.locationId, item_id: other.item_id } });
    try {
      await run(input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] }));
    } finally {
      await prisma.location_item.deleteMany({ where: { location_id: hereB.locationId } });
    }
  });

  it('FR-017d Q29 「지정 품목만 받기」를 켠 위치로 지정 밖 품목은 들어오지 않는다 — 400 LOCATION_ITEM_RESTRICTED · 그 품목을 지정하면 된다', async () => {
    await run(input());
    const other = await prisma.item.create({
      data: { item_code: `${PREFIX}-IT3`, item_name: '다른품목3', item_type_code: 'RAW_MATERIAL', base_uom_id: uomId },
    });
    await prisma.location_item.create({ data: { location_id: hereB.locationId, item_id: other.item_id } });
    await prisma.location.update({ where: { location_id: hereB.locationId }, data: { item_restricted: true } });
    const moving = () => input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] });
    try {
      await expect(run(moving())).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: 'LOCATION_ITEM_RESTRICTED', message: '이 위치는 지정 품목만 받습니다.' })],
      });
      await expect(run(input({ lines: [{ itemId, qty: 1, uomId, to: hereB, ownershipTypeCode: 'OWNED' }] })))
        .rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'LOCATION_ITEM_RESTRICTED' })] });

      await prisma.location_item.create({ data: { location_id: hereB.locationId, item_id: itemId } });
      await run(moving());
    } finally {
      await prisma.location.update({ where: { location_id: hereB.locationId }, data: { item_restricted: false } });
      await prisma.location_item.deleteMany({ where: { location_id: hereB.locationId } });
    }
  });

  it('⭐ 같은 위치 안에서 상태만 바꾸는 줄은 하위가 있어도 된다 — 하위가 생기기 전 재고를 정리한다', async () => {
    await run(input());
    const child = await childOf(hereA);
    try {
      const held = { ...hereA, qualityStatusCode: 'INSPECTION_PENDING' };
      await run(input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: held, ownershipTypeCode: 'OWNED' }] }));
    } finally {
      await prisma.location.delete({ where: { location_id: child } });
    }
  });

  it('⭐ 라인에 from/to_qty_after_transaction 을 남긴다 — 전기 «뒤»의 잔량이다', async () => {
    await run(input());
    const result = await run(
      input({ lines: [{ itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' }] }),
    );

    const line = await prisma.inventory_transaction_line.findFirstOrThrow({
      where: { inventory_transaction_id: result.inventoryTransactionId },
    });
    expect(Number(line.from_qty_after_transaction)).toBe(await onHand(hereA));
    expect(Number(line.to_qty_after_transaction)).toBe(await onHand(hereB));
  });

  it('⭐ 한 전기가 같은 잔액 행을 여러 번 옮겨도 줄마다 그 줄 «뒤»의 잔량을 적는다 — 줄 순서대로 옮긴 것과 같다', async () => {
    await run(input());
    const [a, b] = [await onHand(hereA), await onHand(hereB)];
    const versionOf = async () =>
      (await prisma.inventory_balance.findFirstOrThrow({
        where: { item_id: itemId, warehouse_id: hereA.warehouseId, location_id: hereA.locationId, quality_status_code: 'NORMAL' },
        select: { version_no: true },
      })).version_no;
    const version = await versionOf();

    // A 를 뺐다(−2) 넣고(+5) 다시 뺀다(−1 → B) — 끝 값(+2)보다 낮은 자리(−2)를 지난다.
    const result = await run(input({
      lines: [
        { itemId, qty: 2, uomId, from: hereA, ownershipTypeCode: 'OWNED' },
        { itemId, qty: 5, uomId, to: hereA, ownershipTypeCode: 'OWNED' },
        { itemId, qty: 1, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' },
      ],
    }));

    const lines = await prisma.inventory_transaction_line.findMany({
      where: { inventory_transaction_id: result.inventoryTransactionId },
      orderBy: { line_no: 'asc' },
      select: { from_qty_after_transaction: true, to_qty_after_transaction: true },
    });
    const after = (value: unknown) => (value === null ? null : Number(value));
    expect(lines.map((line) => [after(line.from_qty_after_transaction), after(line.to_qty_after_transaction)])).toEqual([
      [a - 2, null],
      [null, a + 3],
      [a + 2, b + 1],
    ]);
    expect([await onHand(hereA), await onHand(hereB)]).toEqual([a + 2, b + 1]);
    expect(await versionOf()).toBe(version + 3);
  });

  it('⛔ 같은 행을 뺐다가 다시 넣는 전기는 끝 값이 그대로여도 중간에 음수가 되면 막힌다', async () => {
    const have = await onHand(hereB);

    await expect(
      run(input({
        lines: [
          { itemId, qty: have + 1, uomId, from: hereB, ownershipTypeCode: 'OWNED' },
          { itemId, qty: have + 1, uomId, to: hereB, ownershipTypeCode: 'OWNED' },
        ],
      })),
    ).rejects.toThrow();
    expect(await onHand(hereB)).toBe(have);
  });

  it('⭐ 되돌림도 줄마다 그 줄 «뒤»의 잔량을 적는다 — 재고는 원래대로 돌아온다', async () => {
    await run(input());
    const [a, b] = [await onHand(hereA), await onHand(hereB)];
    const posted = await run(input({
      lines: [
        { itemId, qty: 3, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' },
        { itemId, qty: 2, uomId, from: hereA, to: hereB, ownershipTypeCode: 'OWNED' },
      ],
    }));

    const reversed = await prisma.$transaction((tx) => posting.reverse(tx, {
      inventoryTransactionId: posted.inventoryTransactionId,
      businessDate: '2026-09-02',
      occurredAt: new Date('2026-09-02T02:00:00Z'),
    }));

    const lines = await prisma.inventory_transaction_line.findMany({
      where: { inventory_transaction_id: reversed.inventoryTransactionId },
      orderBy: { line_no: 'asc' },
    });
    // 두 끝이 맞바뀐다 — B 에서 빼고 A 에 넣는다. 둘째 줄이 끝나면 처음 값이다.
    expect(lines.map((line) => [Number(line.from_qty_after_transaction), Number(line.to_qty_after_transaction)])).toEqual([
      [b + 2, a - 2],
      [b, a],
    ]);
    expect([await onHand(hereA), await onHand(hereB)]).toEqual([a, b]);
  });

  it('⛔ 같은 (멱등키, 영업일) 재전송은 새 전표를 만들지 않는다', async () => {
    const value = input();

    const first = await run(value);
    const before = await onHand(hereA);
    const second = await run({ ...value, transactionNo: `${value.transactionNo}-again` });

    expect(second.alreadyPosted).toBe(true);
    expect(second.inventoryTransactionId).toBe(first.inventoryTransactionId);
    expect(await onHand(hereA)).toBe(before);
  });

  it('⛔ 영업일이 다르면 같은 멱등키라도 다른 전표다 — C-8 이 막으려는 자리', async () => {
    const value = input();

    const first = await run(value);
    const second = await run({
      ...value,
      businessDate: '2026-09-03',
      transactionNo: `${value.transactionNo}-d2`,
    });

    expect(second.alreadyPosted).toBe(false);
    expect(second.inventoryTransactionId).not.toBe(first.inventoryTransactionId);
  });

  it('⛔ 음수 재고 미허용 품목은 잔량이 음수가 되면 막힌다', async () => {
    await expect(
      run(input({ lines: [{ itemId, qty: 99999, uomId, from: hereB, ownershipTypeCode: 'OWNED' }] })),
    ).rejects.toThrow();
  });

  it('⛔ 원장은 삭제되지 않는다 — 정정은 역트랜잭션이다', async () => {
    const result = await run(input());

    await expect(
      prisma.$executeRaw`
        DELETE FROM inventory.inventory_transaction
         WHERE inventory_transaction_id = ${result.inventoryTransactionId}`,
    ).rejects.toThrow(/역트랜잭션/);
  });

  it('⛔ 원장은 상태 «외» 수정이 막힌다 — 상태 전이만 열려 있다', async () => {
    const result = await run(input());

    // 트리거가 to_jsonb(OLD) - 'status_code' 를 비교한다 — 상태만 바뀌면 지나간다.
    await expect(
      prisma.$executeRaw`
        UPDATE inventory.inventory_transaction SET status_code = 'CANCELLED'
         WHERE inventory_transaction_id = ${result.inventoryTransactionId}`,
    ).resolves.toBe(1);

    await expect(
      prisma.$executeRaw`
        UPDATE inventory.inventory_transaction SET source_document_id = 999
         WHERE inventory_transaction_id = ${result.inventoryTransactionId}`,
    ).rejects.toThrow(/상태 외 수정이 불가/);
  });

  it('⛔ 원장 라인은 수정·삭제가 통째로 막힌다', async () => {
    const result = await run(input());

    await expect(
      prisma.$executeRaw`
        UPDATE inventory.inventory_transaction_line SET qty = 1
         WHERE inventory_transaction_id = ${result.inventoryTransactionId}`,
    ).rejects.toThrow(/역트랜잭션/);
  });

  it('⭐ 같은 «새» 차원에 동시에 전기해도 잃지 않는다 — 두 걸음의 경합 안전', async () => {
    // ①(0 행 만들기)이 동시에 여러 번 도는 자리다. ON CONFLICT DO NOTHING 이 하나만
    // 세우고 나머지는 ②의 UPDATE 가 그 행을 잠그며 줄을 선다.
    const fresh = await makeEndpoint(businessUnitId, BigInt(plantId), 'RACE', 'NORMAL');
    const concurrency = 20;

    await Promise.all(
      Array.from({ length: concurrency }, () =>
        run(input({ lines: [{ itemId, qty: 1, uomId, to: fresh, ownershipTypeCode: 'OWNED' }] })),
      ),
    );

    expect(await onHand(fresh)).toBe(concurrency);
  });

  describe('postMany — 여러 건 한 번에(omf-all-around#509)', () => {
    const runMany = (values: PostingInput[]) => prisma.$transaction((tx) => posting.postMany(tx, values));
    const receipt = (to: PostingEndpoint, qty: number) => input({ lines: [{ itemId, qty, uomId, to, ownershipTypeCode: 'OWNED' }] });
    const lineOf = (id: bigint) => prisma.inventory_transaction_line.findFirstOrThrow({ where: { inventory_transaction_id: id } });

    it('postMany 는 건마다 post 한 것과 같은 원장 머리·줄·잔고·전후 수량을 남긴다', async () => {
      await run(receipt(hereA, 10));
      const fresh = await makeEndpoint(businessUnitId, BigInt(plantId), 'MANY', 'NORMAL');
      const pending = { ...hereA, qualityStatusCode: 'INSPECTION_PENDING' };
      const before = { a: await onHand(hereA), pending: await onHand(hereA, 'INSPECTION_PENDING') };
      const values = [receipt(hereA, 3), receipt(fresh, 4), receipt(pending, 5)];

      const results = await runMany(values);

      expect(results.map((result) => result.alreadyPosted)).toEqual([false, false, false]);
      expect([await onHand(hereA), await onHand(fresh), await onHand(hereA, 'INSPECTION_PENDING')])
        .toEqual([before.a + 3, 4, before.pending + 5]);
      for (const [i, value] of values.entries()) {
        const header = await prisma.inventory_transaction.findUniqueOrThrow({
          where: { inventory_transaction_id_business_date: { inventory_transaction_id: results[i].inventoryTransactionId, business_date: new Date(value.businessDate) } },
        });
        expect(header).toMatchObject({ transaction_no: value.transactionNo, idempotency_key: value.idempotencyKey, status_code: 'POSTED' });
        const line = await lineOf(results[i].inventoryTransactionId);
        expect(line).toMatchObject({ line_no: 1, to_location_id: BigInt(value.lines[0].to?.locationId ?? 0), from_qty_after_transaction: null });
      }
      expect(Number((await lineOf(results[0].inventoryTransactionId)).to_qty_after_transaction)).toBe(before.a + 3);
      expect(Number((await lineOf(results[1].inventoryTransactionId)).to_qty_after_transaction)).toBe(4);
    });

    it('postMany 가 만들고 더한 잔고 행은 post 가 만들고 더한 것과 같다', async () => {
      const [one, many] = [await makeEndpoint(businessUnitId, BigInt(plantId), 'ROW1', 'NORMAL'), await makeEndpoint(businessUnitId, BigInt(plantId), 'ROWN', 'NORMAL')];
      const rowOf = (to: PostingEndpoint) => prisma.inventory_balance.findFirstOrThrow({
        where: { location_id: BigInt(to.locationId), item_id: BigInt(itemId) },
        select: { version_no: true, on_hand_qty: true, available_qty: true, last_transaction_at: true, uom_id: true, lot_id: true, owner_partner_id: true },
      });
      for (const qty of [4, 3]) {
        await run(receipt(one, qty));
        await runMany([receipt(many, qty), receipt(hereB, 1)]);
        expect(await rowOf(many)).toEqual(await rowOf(one));
      }
    });

    it('이미 전기된 멱등 키는 건너뛰고 alreadyPosted 로 돌려준다', async () => {
      const first = receipt(hereB, 2);
      const done = await run(first);
      const before = await onHand(hereA);

      const results = await runMany([{ ...first, transactionNo: `${first.transactionNo}-again` }, receipt(hereA, 6)]);

      expect(results[0]).toMatchObject({ inventoryTransactionId: done.inventoryTransactionId, alreadyPosted: true });
      expect(results[1].alreadyPosted).toBe(false);
      expect(await onHand(hereA)).toBe(before + 6);
    });

    it('⭐ 내는 줄 · 옮기는 줄을 묶어도 건마다 post 한 것과 같은 원장 줄 · 잔고 · ERP 송신을 남긴다 — 같은 행을 여러 건이 건드려도', async () => {
      const at = new Date();
      const recorded = async (name: string, post: (values: PostingInput[]) => Promise<{ inventoryTransactionId: bigint }[]>) => {
        const [from, to] = [await makeEndpoint(businessUnitId, BigInt(plantId), `${name}F`, 'NORMAL'), await makeEndpoint(businessUnitId, BigInt(plantId), `${name}T`, 'NORMAL')];
        await run(receipt(from, 30));
        const line = (qty: number, ends: Partial<PostingInput['lines'][number]>) => ({ itemId, qty, uomId, ownershipTypeCode: 'OWNED', ...ends });
        const inTransit = { ...to, inventoryStatusCode: 'IN_TRANSIT' };
        const results = await post([
          input({ occurredAt: at, transactionTypeCode: 'GOODS_ISSUE', lines: [line(4, { from, to }), line(3, { from })] }),
          input({ occurredAt: at, transactionTypeCode: 'GOODS_ISSUE', lines: [line(5, { from, to })] }),
          input({ occurredAt: at, transactionTypeCode: 'GOODS_ISSUE', erpMove: false, lines: [line(6, { from, to: inTransit })] }),
        ]);
        const side = (id: bigint | null) => (id === null ? null : id === BigInt(from.locationId) ? 'from' : 'to');
        const out = [];
        for (const { inventoryTransactionId: id } of results) {
          const lines = await prisma.inventory_transaction_line.findMany({ where: { inventory_transaction_id: id }, orderBy: { line_no: 'asc' } });
          const sent = await prisma.integration_message.findMany({ where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: id }, select: { interface_code: true }, orderBy: { interface_code: 'asc' } });
          out.push({ sent, lines: lines.map((l) => [l.line_no, Number(l.qty), side(l.from_location_id), l.from_quality_status_code, l.from_inventory_status_code, l.from_qty_after_transaction?.toString() ?? null,
            side(l.to_location_id), l.to_quality_status_code, l.to_inventory_status_code, l.to_qty_after_transaction?.toString() ?? null, l.ownership_type_code]) });
        }
        const balances = await prisma.inventory_balance.findMany({
          where: { location_id: { in: [BigInt(from.locationId), BigInt(to.locationId)] } }, orderBy: [{ location_id: 'asc' }, { inventory_status_code: 'asc' }],
          select: { inventory_status_code: true, on_hand_qty: true, version_no: true, last_transaction_at: true },
        });
        return { out, balances };
      };

      const one = await recorded('EACH', async (values) => { const done = []; for (const value of values) done.push(await run(value)); return done; });
      const many = await recorded('ALL', runMany);

      expect(many).toEqual(one);
      expect(many.out.map((row) => row.lines.map((l) => l[5]))).toEqual([['26', '23'], ['18'], ['12']]);
      expect(many.out.map((row) => row.sent.length)).toEqual([2, 1, 0]);
    });

    it('⛔ 묶은 건 가운데 하나라도 재고가 모자라면 아무것도 남기지 않는다', async () => {
      const from = await makeEndpoint(businessUnitId, BigInt(plantId), 'SHORT', 'NORMAL');
      await run(receipt(from, 5));
      const at = new Date();
      const values = [3, 3].map((qty) => input({ occurredAt: at, lines: [{ itemId, qty, uomId, from, ownershipTypeCode: 'OWNED' }] }));
      await expect(runMany(values)).rejects.toThrow();
      expect(await onHand(from)).toBe(5);
      expect(await prisma.inventory_transaction.count({ where: { transaction_no: { in: values.map((value) => value.transactionNo) } } })).toBe(0);
    });

    it('시각이 다른 건이 같은 잔고 행을 건드리면 한 건씩 돈 것과 같다', async () => {
      await run(receipt(hereA, 10));
      const before = await onHand(hereA);

      const last = new Date('2026-01-02T03:04:05.000Z');
      const twice = await runMany([receipt(hereA, 1), { ...receipt(hereA, 2), occurredAt: last }]);
      expect((await prisma.inventory_balance.findFirstOrThrow({ where: { location_id: hereA.locationId, item_id: itemId, quality_status_code: 'NORMAL', inventory_status_code: hereA.inventoryStatusCode } })).last_transaction_at).toEqual(last);
      expect(Number((await lineOf(twice[1].inventoryTransactionId)).to_qty_after_transaction)).toBe(before + 3);
      await runMany([receipt(hereB, 1), input({ lines: [{ itemId, qty: 4, uomId, from: hereA, ownershipTypeCode: 'OWNED' }] })]);
      expect(await onHand(hereA)).toBe(before + 3 - 4);
    });

    it('잎 위치가 아니거나 허용되지 않은 품목이 하나라도 있으면 아무것도 남기지 않는다', async () => {
      const before = await onHand(hereA);
      const values = [receipt(hereA, 1), receipt(hereB, 1)];
      const child = await childOf(hereB);
      try {
        await expect(runMany(values)).rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'STATE_LOCKED' })] });
      } finally {
        await prisma.location.delete({ where: { location_id: child } });
      }
      await prisma.location.update({ where: { location_id: hereB.locationId }, data: { item_restricted: true } });
      try {
        await expect(runMany(values)).rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'LOCATION_ITEM_RESTRICTED' })] });
      } finally {
        await prisma.location.update({ where: { location_id: hereB.locationId }, data: { item_restricted: false } });
      }
      expect(await onHand(hereA)).toBe(before);
      expect(await prisma.inventory_transaction.count({ where: { transaction_no: { in: values.map((v) => v.transactionNo) } } })).toBe(0);
    });
  });

  describe('집힘 · 소진 여럿을 한 문장으로', () => {
    /** 두 위치에 100 씩 채우고 그 잔액 행의 차원을 준다. */
    async function stocked(): Promise<BalanceDimension[]> {
      await run(input({ lines: [hereA, hereB].map((to) => ({ itemId, qty: 100, uomId, to, ownershipTypeCode: 'OWNED' })) }));
      const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: BigInt(plantId) } });
      return [hereA, hereB].map((endpoint) => ({
        legalEntityId: plant.legal_entity_id, businessUnitId, plantId: plant.plant_id,
        warehouseId: BigInt(endpoint.warehouseId), locationId: BigInt(endpoint.locationId), itemId: BigInt(itemId), lotId: null,
        qualityStatusCode: endpoint.qualityStatusCode, inventoryStatusCode: endpoint.inventoryStatusCode,
        ownershipTypeCode: 'OWNED', ownerPartnerId: null,
      }));
    }
    /** 두 위치의 [집힌 양, version_no] — 행마다 한 번에 옮겨도 한 건씩 옮긴 것과 같은 값이어야 한다. */
    async function picked(): Promise<number[][]> {
      const rows = await prisma.inventory_balance.findMany({ where: { item_id: itemId, quality_status_code: 'NORMAL' } });
      return [hereA, hereB].map((endpoint) => rows.find((row) => Number(row.location_id) === endpoint.locationId))
        .map((row) => [Number(row?.picked_qty), Number(row?.version_no)]);
    }
    const pickMove = (dimension: BalanceDimension, qty: number, line = 0) =>
      ({ dimension, delta: new Prisma.Decimal(qty), inventoryReservationId: null, field: `lines[${String(line)}].pickedQty` });
    const consumeMove = (dimension: BalanceDimension, qty: number) => ({ dimension, qty: new Prisma.Decimal(qty), field: 'issueQty' });

    it('여러 행을 한 번에 집고 한 번에 소진한다 — 같은 행을 두 번 옮기면 합쳐 옮기고 version_no 는 두 번 오른다', async () => {
      const [a, b] = await stocked();
      const [[pickedA, versionA], [pickedB, versionB]] = await picked();

      await prisma.$transaction((tx) => posting.pick(tx, [pickMove(a, 3), pickMove(b, 4), pickMove(a, 2)]));
      expect(await picked()).toEqual([[pickedA + 5, versionA + 2], [pickedB + 4, versionB + 1]]);

      await prisma.$transaction((tx) => posting.consume(tx, [consumeMove(a, 2), consumeMove(b, 4), consumeMove(a, 3)]));
      expect(await picked()).toEqual([[pickedA, versionA + 4], [pickedB, versionB + 2]]);
    });

    it('⛔ 하나라도 가용을 넘으면 어느 행도 집히지 않고, 차례대로 집었을 때 처음 막히는 줄을 400 으로 짚는다', async () => {
      const [a, b] = await stocked();
      const before = await picked();
      const rejected = (moves: ReturnType<typeof pickMove>[]) =>
        prisma.$transaction((tx) => posting.pick(tx, moves)).then(() => null, (error: ContractException) => error.errors);

      // 다른 행이 막힌다 — 첫 줄은 지나고 둘째 줄이 막힌다.
      expect(await rejected([pickMove(a, 3, 0), pickMove(b, 1_000_000, 1)]))
        .toEqual([expect.objectContaining({ field: 'lines[1].pickedQty', code: 'NEGATIVE_BALANCE' })]);
      // 같은 행을 두 번 — 합이 가용을 넘으면 넘기는 그 줄이 막힌다.
      expect(await rejected([pickMove(a, 100, 0), pickMove(b, 1, 1), pickMove(a, 1_000_000, 2)]))
        .toEqual([expect.objectContaining({ field: 'lines[2].pickedQty', code: 'NEGATIVE_BALANCE' })]);
      expect(await picked()).toEqual(before);
    });
  });

  it('⛔ 전기가 실패하면 잔량도 원장도 남지 않는다 — 한 트랜잭션이다', async () => {
    const before = await onHand(hereA);
    const value = input({
      lines: [
        { itemId, qty: 5, uomId, to: hereA, ownershipTypeCode: 'OWNED' },
        { itemId, qty: 99999, uomId, from: hereB, ownershipTypeCode: 'OWNED' },
      ],
    });

    await expect(run(value)).rejects.toThrow();

    expect(await onHand(hereA)).toBe(before);
    expect(
      await prisma.inventory_transaction.findFirst({ where: { transaction_no: value.transactionNo } }),
    ).toBeNull();
  });
});
