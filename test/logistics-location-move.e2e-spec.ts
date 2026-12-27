/**
 * 같은 창고 안 위치 이동 — `POST /logistics/location-moves`(사용자 결정 2026-10-29).
 *
 * ⚠ 원장은 지울 수 없어(append-only) LOT·위치·창고를 FK 로 잡는다 — 마스터는 코드로 찾아 다시 쓰고 LOT 은 시험마다 새로 세운다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { NumberingService } from '../src/core/numbering';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';

const LOGIN_ID = 'e2e-location-move-probe';
const PASSWORD = '위치이동-검사-비밀번호';
const PREFIX = 'LMVE2E';
const ROLE = 'LMVE2E-ROLE';
const WORKER_NO = `${PREFIX}-W1`;
/** PDA 넷 — 이 창고에 지정 · 다른 창고에 지정 · 창고 지정 없음 · 둘 다 지정(기본은 다른 창고). */
type Pda = 'own' | 'other' | 'none' | 'both';
const RUN = Date.now().toString(36).toUpperCase();
const DAY = '2026-10-29';

interface MoveBody {
  stockTransfer: { stockTransferId: number; transferTypeCode: string; fromWarehouseId: number; toWarehouseId: number; receivedAt: string | null };
  lines: { lotId: number; fromLocationId: number; toLocationId: number; receivedQty: number }[];
}

describe('위치 이동 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const tokens = {} as Record<Pda, string>;
  const ids: Record<string, bigint> = {};
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeMasters();
    await makeTerminals(app.get(JwtService));
    await makeUser();
  }, 120_000);

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 같은 창고 안 A → B 를 한 번에 옮긴다 — 이동 전표 LOCATION_MOVE·도착 완료 · 원장 한 줄 · 잔액이 옮겨진다', async () => {
    const lot = await seedLot(10);

    const body = (await move([line(lot, ids.a, ids.b, 4)], 201)) as unknown as MoveBody;

    expect(body.stockTransfer).toMatchObject({
      transferTypeCode: 'LOCATION_MOVE',
      fromWarehouseId: Number(ids.warehouse),
      toWarehouseId: Number(ids.warehouse),
    });
    expect(body.stockTransfer.receivedAt).not.toBeNull();
    expect(body.lines).toEqual([
      expect.objectContaining({ lotId: Number(lot), fromLocationId: Number(ids.a), toLocationId: Number(ids.b), receivedQty: 4 }),
    ]);
    expect([await onHand(lot, ids.a), await onHand(lot, ids.b)]).toEqual([6, 4]);
    const ledger = await prisma.inventory_transaction_line.findMany({
      where: { lot_id: lot },
      select: { from_location_id: true, to_location_id: true, qty: true },
    });
    expect(ledger).toEqual([{ from_location_id: ids.a, to_location_id: ids.b, qty: expect.anything() }]);
  });

  // 하위가 있는 도착은 재고 코어가 막는다(`test/inventory-posting.e2e-spec.ts`).
  it('⛔ 다른 창고 위치 · 같은 위치는 400 INVALID — 잔액 그대로', async () => {
    const lot = await seedLot(10);

    const foreign = await move([line(lot, ids.a, ids.foreign, 1)], 400);
    expect(foreign.errors).toEqual([expect.objectContaining({ field: 'lines[0].toLocationId', code: 'INVALID' })]);
    const same = await move([line(lot, ids.a, ids.a, 1)], 400);
    expect(same.errors).toEqual([expect.objectContaining({ field: 'lines[0].toLocationId', code: 'INVALID' })]);
    expect(await onHand(lot, ids.a)).toBe(10);
  });

  it('⛔ 옮길 수 있는 수량(예약·피킹·보류를 뺀 수량)보다 많으면 400 NEGATIVE_BALANCE', async () => {
    const lot = await seedLot(10, 7);

    const rejected = await move([line(lot, ids.a, ids.b, 4)], 400);

    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'lines[0].qty', code: 'NEGATIVE_BALANCE' })]);
    await move([line(lot, ids.a, ids.b, 3)], 201);
  });

  it('⭐ MOBILE 단말이 사번으로 옮긴다 — 상태 칸 없이 · 잔액이 옮겨지고 감사 기록에 사번 · 단말이 남는다', async () => {
    const lot = await seedLot(10);

    const body = (await move([scan(lot, ids.a, ids.b, 4)], 201, 'own')) as unknown as MoveBody;

    expect([await onHand(lot, ids.a), await onHand(lot, ids.b)]).toEqual([6, 4]);
    const transferId = BigInt(body.stockTransfer.stockTransferId);
    const transfer = await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: transferId }, select: { created_by: true } });
    expect(transfer.created_by).toBeNull();
    const audit = await prisma.audit_event.findMany({
      where: { target_type_code: 'STOCK_TRANSFER', target_id: transferId },
      select: { event_type_code: true, terminal_id: true, after_value: true },
    });
    expect(audit).toEqual([{
      event_type_code: 'CREATE',
      terminal_id: ids.ownTerminal,
      after_value: expect.objectContaining({ workerNo: WORKER_NO, operationKey: 'POST /logistics/location-moves' }),
    }]);
  });

  // 잔고 조회는 LOT 판정(정상)을 보여 주지만 원장 행은 검사 대기다 — PDA 가 조회 값을 실으면 그 행을 못 찾는다.
  it('⭐ 검사 대기로 들어온 잔고도 상태 칸 없이 옮긴다 — 상태는 그대로 따라간다', async () => {
    const lot = await seedLot(10, 0, 'INSPECTION_PENDING');

    const asShown = await move([line(lot, ids.a, ids.b, 4)], 400, 'own');
    expect(asShown.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'NEGATIVE_BALANCE' })]);
    await move([scan(lot, ids.a, ids.b, 4)], 201, 'own');

    expect([
      await onHand(lot, ids.a, 'INSPECTION_PENDING'), await onHand(lot, ids.b, 'INSPECTION_PENDING'), await onHand(lot, ids.b),
    ]).toEqual([6, 4, 0]);
  });

  it('⛔ 이동 중 재고 · 상태가 다른 잔고 둘은 400 INVALID — 잔액 그대로', async () => {
    const transit = await seedLot(10, 0, 'NORMAL', 'IN_TRANSIT');
    const split = await seedLot(10);
    await seedBalance(split, 5, 0, 'INSPECTION_PENDING', 'AVAILABLE');

    const moving = await move([scan(transit, ids.a, ids.b, 1)], 400, 'own');
    const ambiguous = await move([scan(split, ids.a, ids.b, 1)], 400, 'own');

    expect(moving.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'INVALID' })]);
    expect(ambiguous.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'INVALID' })]);
    expect([await onHand(transit, ids.a, 'NORMAL', 'IN_TRANSIT'), await onHand(split, ids.a)]).toEqual([10, 10]);
  });

  it('⛔ 지정된 창고가 아니거나 창고가 지정되지 않은 PDA 는 401 — 잔액 그대로', async () => {
    const lot = await seedLot(10);

    for (const pda of ['other', 'none'] as const) {
      const rejected = await move([scan(lot, ids.a, ids.b, 1)], 401, pda);
      expect(rejected.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: expect.stringContaining('작업 창고') })]);
    }
    expect(await onHand(lot, ids.a)).toBe(10);
  });

  it('창고 둘이 지정된 PDA 는 고른 작업 창고의 자재만 옮긴다 — 지정된 다른 창고 것도 고르지 않으면 401', async () => {
    const lot = await seedLot(10);

    await move([scan(lot, ids.a, ids.b, 1)], 401, 'both');
    await move([scan(lot, ids.a, ids.b, 1)], 401, 'both', ids.warehouse2);
    expect(await onHand(lot, ids.a)).toBe(10);
    await move([scan(lot, ids.a, ids.b, 1)], 201, 'both', ids.warehouse);
    expect(await onHand(lot, ids.b)).toBe(1);
  });

  describe('다시 보낸 이동 — 재고는 한 번만 옮겨진다', () => {
    const moved = async (lot: bigint) => [await onHand(lot, ids.a), await onHand(lot, ids.b)];

    it('⭐ 저장이 실패하면 재고와 전표가 그대로이고, 같은 키로 다시 보내면 한 번만 옮긴다', async () => {
      const lot = await seedLot(10);
      const key = randomUUID();

      await expectOnceAfterFailure(prisma, () => send(lot, key), 201, () => moved(lot));

      expect(await moved(lot)).toEqual([7, 3]);
    });

    it('⭐ 서로 다른 LOT 20건을 동시에 옮기고 실패한 것을 다시 보내도 각각 한 번만 옮겨진다', async () => {
      const lots: bigint[] = [];
      for (let index = 0; index < 20; index += 1) lots.push(await seedLot(10));
      const keys = lots.map(() => randomUUID());

      const first = await Promise.all(lots.map((lot, index) => send(lot, keys[index])));

      for (const [index, response] of first.entries()) {
        if (response.status === 201) continue;
        expect(await moved(lots[index])).toEqual([10, 0]);
        await send(lots[index], keys[index]).expect(201);
      }
      for (const lot of lots) expect(await moved(lot)).toEqual([7, 3]);
    }, 60_000);

    it('같은 키 두 건이 동시에 와도 한 번만 옮긴다', async () => {
      const lot = await seedLot(10);
      const key = randomUUID();

      const [one, two] = await Promise.all([send(lot, key), send(lot, key)]);

      expect([one.status, two.status]).toEqual([201, 201]);
      expect(two.body).toEqual(one.body);
      expect(await moved(lot)).toEqual([7, 3]);
    });

    it('이동 번호가 겹치면 새 번호로 다시 저장한다', async () => {
      const taken = (await send(await seedLot(10), randomUUID()).expect(201)).body as { stockTransfer: { stockTransferNo: string } };
      const lot = await seedLot(10);
      const key = randomUUID();
      const numbering = jest.spyOn(app.get(NumberingService), 'next').mockResolvedValueOnce(taken.stockTransfer.stockTransferNo);
      try {
        const response = await send(lot, key).expect(201);
        expect(numbering).toHaveBeenCalledTimes(2);
        expect((await send(lot, key).expect(201)).body).toEqual(response.body);
      } finally {
        numbering.mockRestore();
      }
      expect(await moved(lot)).toEqual([7, 3]);
    });

    function send(lot: bigint, key: string): request.Test {
      return request(app.getHttpServer()).post('/api/logistics/location-moves').set('Idempotency-Key', key).set('Cookie', cookie)
        .send({ warehouseId: Number(ids.warehouse), businessDate: DAY, occurredAt: '2026-10-29T02:00:00Z', lines: [line(lot, ids.a, ids.b, 3)] });
    }
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  /** PDA 가 아는 것만 — LOT · 출발 · 도착 · 수량. */
  function scan(lotId: bigint, from: bigint, to: bigint, qty: number): Record<string, unknown> {
    return { lotId: Number(lotId), fromLocationId: Number(from), toLocationId: Number(to), qty };
  }

  function line(lotId: bigint, from: bigint, to: bigint, qty: number): Record<string, unknown> {
    return { ...scan(lotId, from, to, qty), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' };
  }

  // 피처 009(2026-11-18 결정) — 품목 지정은 안내다. 「지정 품목만 받기」를 켠 위치만 재고 코어가 막는다.
  it('FR-017b FR-017d Q25 Q29 다른 품목만 지정된 도착 위치 — 꺼져 있으면 옮기고, 켜면 400 LOCATION_ITEM_RESTRICTED', async () => {
    const lot = await seedLot(10);
    const other = await prisma.item.upsert({
      where: { item_code: `${PREFIX}-IT9` }, update: {},
      create: { item_code: `${PREFIX}-IT9`, item_name: '위치이동 다른 품목', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.uom },
    });
    await prisma.location_item.create({ data: { location_id: ids.b, item_id: other.item_id } });
    try {
      await move([line(lot, ids.a, ids.b, 1)], 201);
      await prisma.location.update({ where: { location_id: ids.b }, data: { item_restricted: true } });
      const rejected = await move([line(lot, ids.a, ids.b, 1)], 400);
      expect(rejected.errors).toEqual([expect.objectContaining({ code: 'LOCATION_ITEM_RESTRICTED' })]);
      expect([await onHand(lot, ids.a), await onHand(lot, ids.b)]).toEqual([9, 1]);
    } finally {
      await prisma.location.update({ where: { location_id: ids.b }, data: { item_restricted: false } });
      await prisma.location_item.deleteMany({ where: { location_id: ids.b } });
    }
  });

  /** `pda` 를 주면 그 PDA 의 기기 토큰과 사번으로, 안 주면 세션으로 부른다. */
  async function move(lines: Record<string, unknown>[], expected: number, pda?: Pda, workWarehouse?: bigint): Promise<Record<string, unknown>> {
    const call = request(app.getHttpServer()).post('/api/logistics/location-moves').set('Idempotency-Key', randomUUID());
    if (pda === undefined) void call.set('Cookie', cookie);
    else void call.set('Authorization', `Bearer ${tokens[pda]}`).set('X-Worker-No', WORKER_NO);
    if (workWarehouse !== undefined) void call.set('X-Warehouse-Id', String(workWarehouse));
    const response = await call
      .send({ warehouseId: Number(ids.warehouse), businessDate: DAY, occurredAt: '2026-10-29T02:00:00Z', lines })
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  async function onHand(lotId: bigint, locationId: bigint, quality = 'NORMAL', inventory = 'AVAILABLE'): Promise<number> {
    const row = await prisma.inventory_balance.findFirst({
      where: { lot_id: lotId, location_id: locationId, quality_status_code: quality, inventory_status_code: inventory },
      select: { on_hand_qty: true },
    });
    return row === null ? 0 : Number(row.on_hand_qty);
  }

  async function seedLot(qty: number, reserved = 0, quality = 'NORMAL', inventory = 'AVAILABLE'): Promise<bigint> {
    seq += 1;
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT-${RUN}-${seq}`,
        item_id: ids.item,
        lot_type_code: 'PRODUCT',
        plant_id: ids.plant,
        initial_qty: qty,
        uom_id: ids.uom,
        source_type_code: 'SHIPMENT',
        source_id: 1n,
        status_code: 'NORMAL',
      },
    });
    await seedBalance(lot.lot_id, qty, reserved, quality, inventory);
    return lot.lot_id;
  }

  /** 출발 위치(A)에 잔액 한 줄 — 같은 LOT 에 상태가 다른 줄을 더 세울 때도 쓴다. */
  async function seedBalance(lotId: bigint, qty: number, reserved: number, quality: string, inventory: string): Promise<void> {
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: ids.legal,
        business_unit_id: ids.unit,
        plant_id: ids.plant,
        warehouse_id: ids.warehouse,
        location_id: ids.a,
        item_id: ids.item,
        lot_id: lotId,
        quality_status_code: quality,
        inventory_status_code: inventory,
        ownership_type_code: 'OWNED',
        uom_id: ids.uom,
        on_hand_qty: qty,
        reserved_qty: reserved,
      },
    });
  }

  async function ensure<T>(
    delegate: { findFirst: (a: unknown) => Promise<T | null>; create: (a: unknown) => Promise<T> },
    where: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<T> {
    return (await delegate.findFirst({ where })) ?? (await delegate.create({ data }));
  }

  async function makeMasters(): Promise<void> {
    const plant = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    const unit = await prisma.business_unit.findFirstOrThrow({ orderBy: { business_unit_id: 'asc' } });
    Object.assign(ids, { plant: plant.plant_id, unit: unit.business_unit_id, legal: plant.legal_entity_id });
    const warehouse = (code: string) => ensure(prisma.warehouse, { warehouse_code: code }, {
      plant_id: plant.plant_id,
      business_unit_id: unit.business_unit_id,
      warehouse_code: code,
      warehouse_name: code,
      warehouse_type_code: 'FINISHED',
      management_level_code: 'WAREHOUSE',
    });
    const location = async (warehouseId: bigint, code: string): Promise<bigint> =>
      (await ensure(prisma.location, { warehouse_id: warehouseId, location_code: code }, {
        warehouse_id: warehouseId,
        location_code: code,
        location_name: code,
        location_level_code: 'ZONE',
      })).location_id;
    ids.warehouse = (await warehouse(`${PREFIX}-WH`)).warehouse_id;
    ids.a = await location(ids.warehouse, `${PREFIX}-A`);
    ids.b = await location(ids.warehouse, `${PREFIX}-B`);
    ids.warehouse2 = (await warehouse(`${PREFIX}-WH2`)).warehouse_id;
    ids.foreign = await location(ids.warehouse2, `${PREFIX}-X`);
    const uom = await prisma.uom.findFirstOrThrow({ orderBy: { uom_id: 'asc' } });
    ids.uom = uom.uom_id;
    ids.item = (await ensure(prisma.item, { item_code: `${PREFIX}-IT` }, {
      item_code: `${PREFIX}-IT`, item_name: '위치이동검사품목', item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id,
    })).item_id;
  }

  async function makeTerminals(jwt: JwtService): Promise<void> {
    await ensure(prisma.worker, { worker_no: WORKER_NO }, {
      worker_no: WORKER_NO, worker_name: '위치이동작업자', business_unit_id: ids.unit, plant_id: ids.plant, status_code: 'EMPLOYED',
    });
    const warehouseOf: Record<Pda, bigint | null> = { own: ids.warehouse, other: ids.warehouse2, none: null, both: ids.warehouse2 };
    for (const pda of ['own', 'other', 'none', 'both'] as const) {
      const code = `${PREFIX}-T-${pda}`;
      const terminal = await ensure(prisma.terminal, { terminal_code: code }, {
        terminal_code: code, plant_id: ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseOf[pda],
      });
      ids[`${pda}Terminal`] = terminal.terminal_id;
      tokens[pda] = jwt.sign({
        sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant),
      });
    }
    const extra = { terminal_id: ids.bothTerminal, warehouse_id: ids.warehouse };
    await prisma.terminal_extra_warehouse.upsert({ where: { terminal_id_warehouse_id: extra }, create: extra, update: {} });
  }

  async function makeUser(): Promise<void> {
    const user = await ensure(prisma.app_user, { login_id: LOGIN_ID }, { login_id: LOGIN_ID, user_name: '위치이동프로브', status_code: 'EMPLOYED' });
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '위치이동검사용' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'M-01-10' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    // ⛔ 원장·이동 전표·LOT 은 안 지운다 — 원장이 append-only 이고 그것들을 FK 로 잡는다.
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
