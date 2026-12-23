/**
 * 투입 선입선출 안내(사용자 결정 2026-12-23) — 봉지가 아니라 입하 LOT 묶음으로 보고, 막지 않고 알리기만 한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = '2026-12-08T00:00:00.000Z';

describe('투입 선입선출 안내 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let mine: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `IFO${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
  }, 120_000);

  // 생산 창고 재고를 시험끼리 나눠 쓰지 않게 비운다.
  beforeEach(async () => {
    await prisma.inventory_balance.deleteMany({ where: { warehouse_id: fx.ids.g } });
    mine = (await fx.released('x_10', 100, 1)).workOrderId;
  });

  afterAll(async () => {
    await app.close();
  });

  /** 등록 시각을 정한 봉지 — 직접 등록 재고의 묶음은 등록일이다. */
  async function bag(createdAt: string, data: { parent_lot_id?: bigint; inbound_lot_id?: bigint; expiry_date?: Date } = {}) {
    const lot = await fx.materialLot();
    await prisma.lot.update({ where: { lot_id: lot.lotId }, data: { created_at: new Date(createdAt), ...data } });
    return lot;
  }
  async function inboundLot(receivingDate: string): Promise<{ id: bigint; no: string }> {
    const no = `${fx.prefix}-IL${fx.wip.next()}`;
    // 입하 줄은 이 셈이 읽지 않는다 — 외래 키 검사만 끄고 입하 LOT 한 줄을 심는다.
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      const row = await tx.inbound_lot.create({ data: {
        inbound_lot_no: no, plant_id: fx.wip.ids.plant, item_id: fx.itemA, supplier_id: 0, uom_id: fx.uom, status_code: 'RECEIVED',
        receiving_date: new Date(receivingDate), received_closed_at: new Date(receivingDate), erp_send_mode_code: 'PER_RECEIPT', inbound_receipt_line_id: BigInt(Date.now()) * 1000n + BigInt(fx.wip.next()),
      } });
      return { id: row.inbound_lot_id, no };
    });
  }
  const get = async (path: 'input-check' | 'issued-lots', query: object = {}) => {
    const { body } = await fx.http().get(`/api/production/work-orders/${mine}/${path}`).query(query).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, `GET /production/work-orders/{workOrderId}/${path}`)(body)).toBe(true);
    return body;
  };
  const check = (lot: { lotId: bigint }) => get('input-check', { lotId: Number(lot.lotId) });
  const groups = async () => (await get('issued-lots')).inboundGroups as Record<string, unknown>[];

  it('직접 등록 재고는 공장 현지 등록일로 묶는다 — 더 이른 묶음이 남으면 받으면서 알리고, 가장 이른 묶음이면 알리지 않는다', async () => {
    // 하노이 12-02 06:30 = UTC 12-01 23:30.
    const [early, sameDay, late] = [await bag('2026-12-01T23:30:00Z'), await bag('2026-12-02T03:00:00Z'), await bag('2026-12-05T03:00:00Z')];
    await fx.issue(early.lotId, 30, mine, AT);
    await fx.stock(sameDay.lotId, 20);
    await fx.stock(late.lotId, 40);

    expect(await groups()).toEqual([
      expect.objectContaining({ itemId: Number(fx.itemA), receivedDate: '2026-12-02', remainingQty: 50, lotCount: 2 }),
      expect.objectContaining({ receivedDate: '2026-12-05', remainingQty: 40, lotCount: 1 }),
    ]);
    expect((await groups())[0]).not.toHaveProperty('inboundLotNo');
    expect(await check(late)).toEqual({ accepted: true, remainingQty: 40, uomCode: expect.any(String) as string, earlierStock: { receivedDate: '2026-12-02', remainingQty: 50, uomCode: expect.any(String) as string } });
    expect(await check(sameDay)).not.toHaveProperty('earlierStock');
    // 투입 수량을 미리 채울 양 — 이 W/O 가 가진 봉지 · 다른 W/O 에서 가져올 봉지.
    expect(await check(early)).toMatchObject({ remainingQty: 30 });
    const other = (await fx.released('x_10', 100, 1)).workOrderId;
    expect(await check(await fx.issuedLot(other, 25, AT))).toMatchObject({ accepted: true, remainingQty: 25 });

    // 막지 않는다. 투입한 봉지는 남은 자재에서 빠진다.
    await fx.wip.consumeOnly(mine, early, 30, AT).expect(201);
    expect((await check(late)).earlierStock).toMatchObject({ remainingQty: 20 });
    await fx.wip.consumeOnly(mine, late, 40, AT).expect(201);
  });

  it('분할 봉지는 원래 입하 LOT 의 묶음에 들고 입하일로 줄을 선다', async () => {
    const [older, newer] = [await inboundLot('2026-11-10'), await inboundLot('2026-11-20')];
    // 등록 시각은 거꾸로다 — 봉지를 나눈 때가 아니라 입하일을 본다.
    const parent = await bag('2026-12-05T03:00:00Z', { inbound_lot_id: older.id });
    const piece = await bag('2026-12-06T03:00:00Z', { parent_lot_id: parent.lotId });
    const other = await bag('2026-12-01T03:00:00Z', { inbound_lot_id: newer.id });
    for (const lot of [parent, piece, other]) await fx.stock(lot.lotId, 10);

    expect((await groups()).map((row) => [row.inboundLotNo, row.receivedDate, row.remainingQty, row.lotCount])).toEqual([
      [older.no, '2026-11-10', 20, 2], [newer.no, '2026-11-20', 10, 1],
    ]);
    expect((await check(other)).earlierStock).toMatchObject({ inboundLotNo: older.no, receivedDate: '2026-11-10', remainingQty: 20 });
    expect(await check(piece)).not.toHaveProperty('earlierStock');
  });

  it('생산 창고에 있는 생산 LOT 은 세지 않는다 — 스캔하면 거절되는 LOT 이다', async () => {
    const [material, produced] = [await bag('2026-12-05T03:00:00Z'), await bag('2026-12-01T03:00:00Z')];
    await prisma.lot.update({ where: { lot_id: produced.lotId }, data: { lot_type_code: 'PRODUCTION' } });
    for (const lot of [material, produced]) await fx.stock(lot.lotId, 10);
    expect(await check(produced)).toMatchObject({ accepted: false });
    expect(await groups()).toEqual([expect.objectContaining({ receivedDate: '2026-12-05', remainingQty: 10, lotCount: 1 })]);
    expect(await check(material)).not.toHaveProperty('earlierStock');
  });

  it('유효기한 관리 품목은 유효기한이 이른 묶음이 먼저다', async () => {
    const before = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    await prisma.item.update({ where: { item_id: fx.itemA }, data: { fifo_policy_code: 'FEFO', shelf_life_days: 365 } });
    try {
      const longer = await bag('2026-12-01T03:00:00Z', { expiry_date: new Date('2027-12-01') });
      const sooner = await bag('2026-12-05T03:00:00Z', { expiry_date: new Date('2027-01-31') });
      for (const lot of [longer, sooner]) await fx.stock(lot.lotId, 10);
      expect((await groups()).map((row) => row.expiryDate)).toEqual(['2027-01-31', '2027-12-01']);
      expect((await check(longer)).earlierStock).toMatchObject({ receivedDate: '2026-12-05', expiryDate: '2027-01-31' });
      expect(await check(sooner)).not.toHaveProperty('earlierStock');
    } finally {
      await prisma.item.update({ where: { item_id: fx.itemA }, data: { fifo_policy_code: before.fifo_policy_code, shelf_life_days: before.shelf_life_days } });
    }
  });
});
