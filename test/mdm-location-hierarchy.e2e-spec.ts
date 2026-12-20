/**
 * 위치 계층 — 창고 › 구역 › 랙 › 층 › 셀(장부 P-154).
 *
 * 단계는 서버가 상위를 보고 정하고, 재고는 맨 아래 위치에만 둔다 — 재고가 있는 위치는 하위를 받지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-lochier-probe';
const PASSWORD = '위치-계층-검사-비밀번호';
const PREFIX = 'LOCHIER';
const ROLE = 'E2E_LOCHIER';

const key = (): string => randomUUID();

interface LocationBody {
  locationId: number;
  locationCode: string;
  locationLevelCode: string | null;
  isLeaf: boolean;
}

describe('위치 계층 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let warehouseId: number;
  let serial = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '계층검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '계층검사용' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-06-07' } });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = await login();

    warehouseId = await createWarehouse(`${PREFIX}-WH1`);
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 상위가 없으면 구역 · 구역 밑 랙 · 랙 밑 층 · 층 밑 셀 — 단계는 서버가 정한다', async () => {
    const zone = await create();
    const rack = await create(zone.locationId);
    const level = await create(rack.locationId);
    const cell = await create(level.locationId);

    expect([zone, rack, level, cell].map((row) => row.locationLevelCode)).toEqual(['ZONE', 'RACK', 'LEVEL', 'CELL']);
  });

  it('⛔ 셀 밑에는 둘 수 없다 — 400 INVALID(parentLocationId)', async () => {
    const cell = await chain(4);

    const rejected = await send({ parentLocationId: cell.locationId }, 400);

    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'INVALID' })]);
  });

  it('⭐ 서버가 만든 자리는 구역이고 그 밑에는 둘 수 없다', async () => {
    const system = await prisma.location.findMany({
      where: { warehouse_id: warehouseId, NOT: { system_role_code: null } },
      select: { location_id: true, location_level_code: true },
    });
    expect(system.map((row) => row.location_level_code)).toEqual(['ZONE', 'ZONE']);

    for (const row of system) {
      const rejected = await send({ parentLocationId: Number(row.location_id) }, 400);
      expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'INVALID' })]);
    }
  });

  it('⛔ 보낸 단계가 상위와 맞지 않으면 400 INVALID(locationLevelCode) · 맞으면 그대로 받는다', async () => {
    const zone = await create();

    const rejected = await send({ parentLocationId: zone.locationId, locationLevelCode: 'CELL' }, 400);
    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'locationLevelCode', code: 'INVALID' })]);

    const accepted = await send({ parentLocationId: zone.locationId, locationLevelCode: 'RACK' }, 201);
    expect(accepted.locationLevelCode).toBe('RACK');
  });

  it('⛔ 재고가 있는 위치 밑에는 둘 수 없다 — 400 STATE_LOCKED(parentLocationId) · 재고가 0 이면 된다', async () => {
    const zone = await create();
    const balanceId = await stock(zone.locationId, 5);

    const rejected = await send({ parentLocationId: zone.locationId }, 400);
    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'STATE_LOCKED' })]);

    await prisma.inventory_balance.update({ where: { inventory_balance_id: balanceId }, data: { on_hand_qty: 0 } });
    await send({ parentLocationId: zone.locationId }, 201);
  });

  it('⛔ 재고가 있는 위치의 꺼진 하위는 켤 수 없다 — 400 STATE_LOCKED', async () => {
    const zone = await create();
    const rack = await create(zone.locationId);
    const off = await transition(rack.locationId, 'deactivate', 200);
    expect(off.isActive).toBe(false);
    await stock(zone.locationId, 3);

    const rejected = await transition(rack.locationId, 'activate', 400);

    expect(rejected.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'STATE_LOCKED' })]);
  });

  it('⛔ 상위는 바꿀 수 없다 — 다른 값이면 400 INVALID(parentLocationId) · 저장된 값을 실어 보내면 받는다', async () => {
    const zone = await create();
    const otherZone = await create();
    const rack = await create(zone.locationId);

    const rejected = await update(rack.locationId, { parentLocationId: otherZone.locationId }, 400);
    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'INVALID' })]);
    const kept = await update(rack.locationId, { parentLocationId: zone.locationId, locationName: '고친 랙' }, 200);
    expect(kept).toMatchObject({ parentLocationId: zone.locationId, locationName: '고친 랙' });
  });

  it('⭐ 코드는 서버가 발행한다 — {창고 위치 코드}-Z01 · -R001 · -L01 · -C01 · 같은 상위 안 다음 번호 · 꺼진 번호도 다시 쓰지 않는다', async () => {
    const fresh = await createWarehouse(`${PREFIX}-WH2`);
    // 창고 코드가 아니라 창고 위치 코드로 시작한다(#292).
    const head = await prefixOf(fresh);
    // 화면이 코드를 실어 보내도 쓰지 않는다.
    const zone = await send({ warehouseId: fresh, locationCode: 'MINE' }, 201);
    const rack = await send({ warehouseId: fresh, parentLocationId: zone.locationId }, 201);
    const level = await send({ warehouseId: fresh, parentLocationId: rack.locationId }, 201);
    const cell = await send({ warehouseId: fresh, parentLocationId: level.locationId }, 201);
    expect([zone, rack, level, cell].map((row) => row.locationCode))
      .toEqual(['Z01', 'Z01-R001', 'Z01-R001-L01', 'Z01-R001-L01-C01'].map((code) => `${head}-${code}`));

    const second = await send({ warehouseId: fresh, parentLocationId: zone.locationId }, 201);
    await transition(second.locationId, 'deactivate', 200);
    const third = await send({ warehouseId: fresh, parentLocationId: zone.locationId }, 201);
    expect([second.locationCode, third.locationCode]).toEqual([`${head}-Z01-R002`, `${head}-Z01-R003`]);
  });

  it('⭐ 목록을 상위·단계로 나눠 받는다', async () => {
    const fresh = await createWarehouse(`${PREFIX}-WH3`);
    const head = await prefixOf(fresh);
    const zone = await send({ warehouseId: fresh }, 201);
    const rack = await send({ warehouseId: fresh, parentLocationId: zone.locationId }, 201);
    await send({ warehouseId: fresh, parentLocationId: rack.locationId }, 201);

    const children = await list(fresh, { parentLocationId: String(zone.locationId) });
    expect(children.map((row) => row.locationId)).toEqual([rack.locationId]);
    const zones = await list(fresh, { locationLevelCode: 'ZONE' });
    expect(zones.map((row) => row.locationCode).sort()).toEqual(['SYS-STAGING', 'SYS-WHOLE', 'Z01'].map((code) => `${head}-${code}`));
  });

  it('⭐ 목록·상세가 단계와 isLeaf 를 싣는다 — 하위를 끄면 다시 맨 아래다', async () => {
    const zone = await create();
    const rack = await create(zone.locationId);

    expect(await detail(zone.locationId)).toMatchObject({ locationLevelCode: 'ZONE', isLeaf: false });
    expect(await detail(rack.locationId)).toMatchObject({ locationLevelCode: 'RACK', isLeaf: true });
    const list = await request(app.getHttpServer())
      .get(`/api/mdm/locations?warehouseId=${warehouseId}&size=200`)
      .set('Cookie', cookie)
      .expect(200);
    const listed = (list.body.items as LocationBody[]).find((row) => row.locationId === zone.locationId);
    expect(listed).toMatchObject({ locationLevelCode: 'ZONE', isLeaf: false });

    await transition(rack.locationId, 'deactivate', 200);
    expect(await detail(zone.locationId)).toMatchObject({ isLeaf: true });
  });

  it('⭐ 랙 하나 만들기 — 랙 1 · 층 3 · 층마다 셀 2 를 한 번에, 코드는 {구역}-R001-L01-C01 꼴', async () => {
    const zone = await create();

    const rack = await buildRack(zone.locationId, 3, 2, 201);

    expect(rack).toMatchObject({ locationCode: `${zone.locationCode}-R001`, locationLevelCode: 'RACK', isLeaf: false });
    const levels = await childrenOf(rack.locationId as number);
    expect(levels.map((row) => row.location_code)).toEqual(['L01', 'L02', 'L03'].map((tail) => `${rack.locationCode}-${tail}`));
    const cells = await childrenOf(Number(levels[2].location_id));
    expect(cells.map((row) => [row.location_code, row.location_level_code]))
      .toEqual([[`${rack.locationCode}-L03-C01`, 'CELL'], [`${rack.locationCode}-L03-C02`, 'CELL']]);
  });

  it('⛔ 랙은 사람이 만든 켜진 구역 밑에만 — 랙 밑 · 서버가 만든 자리 밑 400 INVALID · 재고 있는 구역 400 STATE_LOCKED · 하나도 안 만든다', async () => {
    const zone = await create();
    const rack = await create(zone.locationId);
    const staging = await prisma.location.findFirstOrThrow({
      where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' },
      select: { location_id: true },
    });
    const stocked = await create();
    await stock(stocked.locationId, 4);
    const before = await prisma.location.count({ where: { warehouse_id: warehouseId } });

    for (const parent of [rack.locationId, Number(staging.location_id)]) {
      const rejected = await buildRack(parent, 2, 2, 400);
      expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'INVALID' })]);
    }
    const full = await buildRack(stocked.locationId, 2, 2, 400);
    expect(full.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'STATE_LOCKED' })]);
    expect(await prisma.location.count({ where: { warehouse_id: warehouseId } })).toBe(before);
  });

  it('⭐ 층 0 · 셀 0 이면 랙 하나만 만들고 그 랙이 맨 아래 위치다 — 층 0 에 셀이 있으면 400 INVALID · 하나도 안 만든다', async () => {
    const zone = await create();

    const rack = await buildRack(zone.locationId, 0, 0, 201);

    expect(rack).toMatchObject({ locationCode: `${zone.locationCode}-R001`, locationLevelCode: 'RACK', isLeaf: true });
    expect(await childrenOf(rack.locationId as number)).toEqual([]);
    const before = await prisma.location.count({ where: { warehouse_id: warehouseId } });
    const rejected = await buildRack(zone.locationId, 0, 3, 400);
    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'cellCountPerLevel', code: 'INVALID' })]);
    expect(await prisma.location.count({ where: { warehouse_id: warehouseId } })).toBe(before);
  });

  it('⭐ 재고가 없으면 밑의 위치까지 함께 지운다 — 목록에서 빠지고 행은 남아, 지운 번호는 다시 발행하지 않는다', async () => {
    const zone = await create();
    const rack = await buildRack(zone.locationId, 2, 3, 201);
    const branch = { warehouse_id: warehouseId, location_code: { startsWith: rack.locationCode as string } };
    const [level] = await childrenOf(rack.locationId as number);
    const [cell] = await childrenOf(Number(level.location_id));
    await stock(Number(cell.location_id), 0);

    await removeLocation(rack.locationId as number, 204);

    expect(await prisma.location.count({ where: { ...branch, is_deleted: true, is_active: false } })).toBe(1 + 2 + 6);
    expect(await list(warehouseId, { parentLocationId: String(zone.locationId) })).toEqual([]);
    const again = await buildRack(zone.locationId, 1, 1, 201);
    expect([rack.locationCode, again.locationCode]).toEqual([`${zone.locationCode}-R001`, `${zone.locationCode}-R002`]);
  });

  it('⛔ 지운 위치는 없는 위치다 — 다시 지우기·켜기·고치기는 404, 그 밑에 만들기는 400', async () => {
    const zone = await create();
    await removeLocation(zone.locationId, 204);

    await removeLocation(zone.locationId, 404);
    await transition(zone.locationId, 'activate', 404);
    await update(zone.locationId, {}, 404);
    const rejected = await send({ parentLocationId: zone.locationId }, 400);
    expect(rejected.errors).toEqual([expect.objectContaining({ field: 'parentLocationId', code: 'INVALID' })]);
  });

  it('⛔ 가지 안의 하나라도 재고가 있으면 지우지 않는다 — 400 STATE_LOCKED · 하나도 안 지운다 · 서버가 만든 자리도 400', async () => {
    const zone = await create();
    const rack = await buildRack(zone.locationId, 1, 2, 201);
    const [level] = await childrenOf(rack.locationId as number);
    const [cell] = await childrenOf(Number(level.location_id));
    await stock(Number(cell.location_id), 1);

    const rejected = await removeLocation(zone.locationId, 400);

    expect(rejected.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'STATE_LOCKED' })]);
    expect(await prisma.location.count({
      where: { warehouse_id: warehouseId, location_code: { startsWith: zone.locationCode }, is_deleted: false, is_active: true },
    })).toBe(5);
    const staging = await prisma.location.findFirstOrThrow({
      where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' },
      select: { location_id: true },
    });
    await removeLocation(Number(staging.location_id), 400);
  });

  it('⭐ 지정 품목을 통째로 바꾸고 다시 읽는다 — 빈 배열이면 풀린다 · 위치의 hasItemRestriction', async () => {
    const zone = await create();
    const [one, two] = await itemIds();

    const set = await restrict(zone.locationId, [two, one, one], 200);
    expect((set.items as { itemId: number }[]).map((row) => row.itemId).sort()).toEqual([one, two].sort());
    expect(await detail(zone.locationId)).toMatchObject({ hasItemRestriction: true });

    const cleared = await restrict(zone.locationId, [], 200);
    expect(cleared.items).toEqual([]);
    expect(await detail(zone.locationId)).toMatchObject({ hasItemRestriction: false });
  });

  // 피처 009(omf-all-around#294 · 2026-11-18 결정) — 품목 지정은 안내다. 지정 밖 재고 검사는 「지정 품목만 받기」를 켤 때·켠 위치에서만.
  it('FR-017b 「지정 품목만 받기」가 꺼진 위치는 지정 밖 품목의 재고가 있어도 지정 품목을 저장한다', async () => {
    const zone = await create();
    const [one, two] = await itemIds();
    await stock(zone.locationId, 5);

    const saved = await restrict(zone.locationId, [two], 200);
    expect((saved.items as { itemId: number }[]).map((row) => row.itemId)).toEqual([two]);
    expect(await detail(zone.locationId)).toMatchObject({ hasItemRestriction: true, itemRestricted: false });
    await restrict(zone.locationId, [one], 200);
  });

  it('FR-017c Q26 「지정 품목만 받기」 켜기 — 지정 0개·지정 밖 재고·시스템 자리는 400, 조건이 맞으면 켜지고 끄기는 늘 된다', async () => {
    const zone = await create();
    const [one, two] = await itemIds();
    expect(await detail(zone.locationId)).toMatchObject({ itemRestricted: false });

    const empty = await update(zone.locationId, { itemRestricted: true }, 400);
    expect(empty.errors).toEqual([expect.objectContaining({ field: 'itemRestricted', code: 'STATE_LOCKED', message: expect.stringContaining('지정 품목') })]);

    await restrict(zone.locationId, [two], 200);
    await stock(zone.locationId, 5);
    const outside = await update(zone.locationId, { itemRestricted: true }, 400);
    expect(outside.errors).toEqual([expect.objectContaining({ field: 'itemRestricted', code: 'STATE_LOCKED', message: expect.stringContaining('지정 밖') })]);

    await restrict(zone.locationId, [one, two], 200);
    const on = await update(zone.locationId, { itemRestricted: true }, 200);
    expect(on).toMatchObject({ itemRestricted: true, hasItemRestriction: true });
    // 켠 위치는 지정을 바꿀 때도 같은 조건이다 — 지정 밖 재고·지정 0개면 막는다.
    expect((await restrict(zone.locationId, [two], 400)).errors).toEqual([expect.objectContaining({ field: 'itemIds', code: 'STATE_LOCKED' })]);
    expect((await restrict(zone.locationId, [], 400)).errors).toEqual([expect.objectContaining({ field: 'itemIds', code: 'STATE_LOCKED' })]);

    const off = await update(zone.locationId, { itemRestricted: false }, 200);
    expect(off).toMatchObject({ itemRestricted: false });

    const staging = await prisma.location.findFirstOrThrow({ where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' }, select: { location_id: true } });
    const system = await update(Number(staging.location_id), { itemRestricted: true }, 400);
    expect(system.errors).toEqual([expect.objectContaining({ field: 'itemRestricted', code: 'STATE_LOCKED' })]);
    await update(Number(staging.location_id), { itemRestricted: false }, 200);
  });

  it('⛔ 서버가 만든 자리 · 없는 품목은 400', async () => {
    const zone = await create();
    const staging = await prisma.location.findFirstOrThrow({
      where: { warehouse_id: warehouseId, system_role_code: 'PUTAWAY_STAGING' },
      select: { location_id: true },
    });
    const [one] = await itemIds();

    const system = await restrict(Number(staging.location_id), [one], 400);
    expect(system.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED' })]);
    const unknown = await restrict(zone.locationId, [999999999], 400);
    expect(unknown.errors).toEqual([expect.objectContaining({ field: 'itemIds', code: 'INVALID' })]);
  });

  it('⭐ 지정 품목이 걸린 위치도 지워진다 — 그 품목의 위치 목록에서도 빠진다', async () => {
    const zone = await create();
    const [one] = await itemIds();
    await restrict(zone.locationId, [one], 200);

    await removeLocation(zone.locationId, 204);

    expect((await list(warehouseId, { itemId: String(one) })).map((row) => row.locationId)).not.toContain(zone.locationId);
  });

  it('⭐ 끄면 밑의 위치도 함께 꺼지고, 켜면 함께 켜진다', async () => {
    const zone = await create();
    const rack = await buildRack(zone.locationId, 2, 2, 201);
    const branch = { warehouse_id: warehouseId, location_code: { startsWith: zone.locationCode } };

    const off = await transition(zone.locationId, 'deactivate', 200);
    expect(off.isActive).toBe(false);
    expect(await prisma.location.count({ where: { ...branch, is_active: true } })).toBe(0);

    await transition(zone.locationId, 'activate', 200);
    expect(await prisma.location.count({ where: { ...branch, is_active: false } })).toBe(0);
    expect(await prisma.location.count({ where: branch })).toBe(1 + 1 + 2 + 4);
    expect(rack.locationCode).toBe(`${zone.locationCode}-R001`);
  });

  it('⛔ 가지 안에 재고가 있으면 끌 수 없다 — 400 STATE_LOCKED · 하나도 안 꺼진다', async () => {
    const zone = await create();
    const rack = await buildRack(zone.locationId, 1, 2, 201);
    const [level] = await childrenOf(rack.locationId as number);
    const [cell] = await childrenOf(Number(level.location_id));
    await stock(Number(cell.location_id), 3);

    const rejected = await transition(zone.locationId, 'deactivate', 400);

    expect(rejected.errors).toEqual([expect.objectContaining({ scope: 'screen', code: 'STATE_LOCKED' })]);
    expect(await prisma.location.count({
      where: { warehouse_id: warehouseId, location_code: { startsWith: zone.locationCode }, is_active: false },
    })).toBe(0);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  async function create(parentLocationId?: number): Promise<LocationBody> {
    return (await send(parentLocationId === undefined ? {} : { parentLocationId }, 201)) as unknown as LocationBody;
  }

  /** 구역부터 `depth` 단계 내려간 맨 아래 위치. */
  async function chain(depth: number): Promise<LocationBody> {
    let last = await create();
    for (let n = 1; n < depth; n += 1) last = await create(last.locationId);
    return last;
  }

  async function send(extra: Record<string, unknown>, expected: number): Promise<Record<string, unknown> & LocationBody> {
    serial += 1;
    const code = `${PREFIX}-${serial}`;
    const response = await request(app.getHttpServer())
      .post('/api/mdm/locations')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ warehouseId, locationName: code, ...extra })
      .expect(expected);
    return response.body as Record<string, unknown> & LocationBody;
  }

  async function update(
    locationId: number,
    extra: Record<string, unknown>,
    expected: number,
  ): Promise<Record<string, unknown>> {
    const current = await request(app.getHttpServer())
      .get(`/api/mdm/locations/${locationId}`)
      .set('Cookie', cookie)
      .expect(200);
    const location = current.body.location as Record<string, unknown>;
    const response = await request(app.getHttpServer())
      .put(`/api/mdm/locations/${locationId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', current.headers.etag)
      .send({ locationName: location.locationName, ...extra })
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  async function transition(
    locationId: number,
    action: 'activate' | 'deactivate',
    expected: number,
  ): Promise<Record<string, unknown>> {
    const current = await request(app.getHttpServer())
      .get(`/api/mdm/locations/${locationId}`)
      .set('Cookie', cookie)
      .expect(200);
    const response = await request(app.getHttpServer())
      .post(`/api/mdm/locations/${locationId}:${action}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', current.headers.etag)
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  async function buildRack(
    parentLocationId: number,
    levelCount: number,
    cellCountPerLevel: number,
    expected: number,
  ): Promise<Record<string, unknown>> {
    const response = await request(app.getHttpServer())
      .post('/api/mdm/locations:rack')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ parentLocationId, levelCount, cellCountPerLevel })
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  async function removeLocation(locationId: number, expected: number): Promise<Record<string, unknown>> {
    const response = await request(app.getHttpServer())
      .delete(`/api/mdm/locations/${locationId}`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  function childrenOf(locationId: number): Promise<{ location_id: bigint; location_code: string; location_level_code: string | null }[]> {
    return prisma.location.findMany({
      where: { parent_location_id: locationId },
      select: { location_id: true, location_code: true, location_level_code: true },
      orderBy: { location_code: 'asc' },
    });
  }

  async function restrict(locationId: number, ids: number[], expected: number): Promise<Record<string, unknown>> {
    const response = await request(app.getHttpServer())
      .put(`/api/mdm/locations/${locationId}/items`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({ itemIds: ids })
      .expect(expected);
    return response.body as Record<string, unknown>;
  }

  async function itemIds(): Promise<number[]> {
    const rows = await prisma.item.findMany({
      where: { item_code: { in: [`${PREFIX}-IT`, `${PREFIX}-IT2`] } },
      orderBy: { item_code: 'asc' },
      select: { item_id: true },
    });
    return rows.map((row) => Number(row.item_id));
  }

  async function list(inWarehouse: number, query: Record<string, string>): Promise<LocationBody[]> {
    const response = await request(app.getHttpServer())
      .get('/api/mdm/locations')
      .query({ warehouseId: String(inWarehouse), size: '200', ...query })
      .set('Cookie', cookie)
      .expect(200);
    return response.body.items as LocationBody[];
  }

  async function detail(locationId: number): Promise<Record<string, unknown>> {
    const response = await request(app.getHttpServer())
      .get(`/api/mdm/locations/${locationId}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body.location as Record<string, unknown>;
  }

  /** 그 위치에 재고 한 행 — 잔량만 보면 되므로 LOT 없이 둔다. */
  async function stock(locationId: number, qty: number, itemCode = `${PREFIX}-IT`): Promise<bigint> {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({
      where: { warehouse_id: warehouseId },
      include: { plant: { select: { legal_entity_id: true } } },
    });
    const item = await prisma.item.findUniqueOrThrow({ where: { item_code: itemCode } });
    const row = await prisma.inventory_balance.create({
      data: {
        legal_entity_id: warehouse.plant.legal_entity_id,
        business_unit_id: warehouse.business_unit_id,
        plant_id: warehouse.plant_id,
        warehouse_id: warehouse.warehouse_id,
        location_id: locationId,
        item_id: item.item_id,
        quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE',
        ownership_type_code: 'OWNED',
        uom_id: item.base_uom_id,
        on_hand_qty: qty,
      },
    });
    return row.inventory_balance_id;
  }

  /** 창고 위치 코드 — 위치 코드 앞 조각(#292). 창고를 넣을 때 DB 가 무작위로 채운다. */
  async function prefixOf(warehouseId: number | bigint): Promise<string> {
    const row = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: warehouseId }, select: { location_prefix: true } });
    return row.location_prefix;
  }

  async function createWarehouse(warehouseCode: string): Promise<number> {
    const plant = await prisma.plant.findFirstOrThrow();
    const unit = await prisma.business_unit.findFirstOrThrow();
    const created = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: warehouseCode,
        warehouse_name: warehouseCode,
        warehouse_type_code: await firstCode('WAREHOUSE_TYPE'),
        management_level_code: 'WAREHOUSE',
      },
    });
    if (warehouseCode.endsWith('WH1')) {
      const uom = await prisma.uom.findFirstOrThrow({ orderBy: { uom_id: 'asc' } });
      for (const [code, name] of [[`${PREFIX}-IT`, '계층검사품목'], [`${PREFIX}-IT2`, '계층검사품목2']]) {
        await prisma.item.create({ data: { item_code: code, item_name: name, item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id } });
      }
    }
    return Number(created.warehouse_id);
  }

  async function firstCode(groupCode: string): Promise<string> {
    const value = await prisma.code_value.findFirstOrThrow({
      where: { is_active: true, code_group: { group_code: groupCode } },
      orderBy: { display_order: 'asc' },
    });
    return value.code;
  }

  async function login(): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    const ourItems = { item_code: { startsWith: `${PREFIX}-IT` } };
    await prisma.inventory_balance.deleteMany({ where: { item: ourItems } });
    await prisma.location_item.deleteMany({ where: { item: ourItems } });
    await prisma.item.deleteMany({ where: ourItems });
    // 자식 → 부모 순. 한 문장 안의 자기참조 FK 는 문장 끝에 본다.
    await prisma.location.deleteMany({
      where: { warehouse: { warehouse_code: { startsWith: PREFIX } }, NOT: { parent_location_id: null } },
    });
    await prisma.location.deleteMany({
      where: { warehouse: { warehouse_code: { startsWith: PREFIX } }, system_role_code: null },
    });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
