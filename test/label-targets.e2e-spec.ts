/** 라벨 발행 대상 목록 — POP 금형/설비 라벨(P-05-03) · 위치 라벨(P-06-01) · 사용자 승인 2026-12-26. */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `LBT${randomUUID().slice(0, 6).toUpperCase()}`;

interface ToolRow { code: string; labelState: string }
interface LocationRow { location: { locationCode: string; isActive: boolean }; issueCount: number; lastPrintOutcome: string | null }

describe('라벨 발행 대상 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let [plant, foreignPlant] = [0n, 0n];
  const tokens: Record<string, string> = {};
  const issued: bigint[] = [];
  let workerId = 0n;

  const issue = async (documentType: string, targetType: string, targetId: bigint, seq: number, at: string, outcome: string | null): Promise<void> => {
    const row = await prisma.document_issue_log.create({
      data: {
        document_type_code: documentType, target_type_code: targetType, target_id: targetId, issued_worker_id: workerId,
        issue_seq: seq, reissue_reason_code: seq > 1 ? 'DAMAGED' : null, issued_at: new Date(at),
        ...(outcome === null ? {} : {
          print_outcome_code: outcome, print_reported_at: new Date(at), print_reported_worker_id: workerId, print_failure_reason: outcome === 'FAILED' ? '용지 걸림' : null,
        }),
      },
    });
    issued.push(row.document_issue_log_id);
  };
  const get = (path: string, query: object, token = 'POP'): request.Test =>
    request(app.getHttpServer()).get(`/api/app/${path}`).query(query).set('Authorization', `Bearer ${tokens[token]}`);
  const matchesContract = (path: string, body: unknown): void => {
    const matches = contractValidator('app-공통.json', `GET /app/${path}`);
    expect(matches(body) || matches.errors).toBe(true);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    plant = await fx.plant('P');
    const { business_unit_id } = await prisma.plant.findUniqueOrThrow({ where: { plant_id: plant } });
    workerId = (await prisma.worker.create({ data: { worker_no: `${PREFIX}-W`, worker_name: 'w', business_unit_id: business_unit_id as bigint, plant_id: plant, status_code: 'ACTIVE' } })).worker_id;
    foreignPlant = await fx.plant('Q');
    // 창고가 없는 POP 도 읽는다 — 라벨 발행은 공장 축 화면이다.
    for (const [key, type] of [['POP', 'POP'], ['PDA', 'MOBILE']]) {
      const row = await prisma.terminal.create({ data: { terminal_code: `${PREFIX}-${key}`, plant_id: plant, terminal_type_code: type, status_code: 'RUNNING' } });
      tokens[key] = app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plant) });
    }
  }, 120_000);

  afterAll(async () => {
    await prisma.document_issue_log.deleteMany({ where: { document_issue_log_id: { in: issued } } });
    await prisma.mold.deleteMany({ where: { mold_code: { startsWith: PREFIX } } });
    await prisma.equipment.deleteMany({ where: { equipment_code: { startsWith: PREFIX } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: PREFIX } } });
    await fx.cleanup();
    await app.close();
  });

  describe('금형 · 설비', () => {
    const list = async (query: object): Promise<{ items: ToolRow[]; page: { total: number }; unprintedCount: number }> =>
      (await get('tool-label-targets', { targetTypeCode: 'MOLD', ...query }).expect(200)).body;
    const codes = (body: { items: ToolRow[] }): string[] => body.items.map((row) => row.code.slice(PREFIX.length + 1));

    beforeAll(async () => {
      const mold = (key: string, extra: object = {}) => prisma.mold.create({
        data: { plant_id: plant, mold_code: `${PREFIX}-${key}`, mold_name: `Tool ${key}`, status_code: 'IN_SERVICE', tool_type_code: 'MOLD', cavity_count: 2, ...extra },
      });
      const c = await mold('M-C');
      const b = await mold('M-B', { mold_name: 'Upper CASE' });
      const a = await mold('M-A');
      const a2 = await mold('M-A2');
      await mold('M-OFF', { is_active: false });
      await mold('M-GONE', { status_code: 'DISPOSED' });
      await mold('M-FAR', { plant_id: foreignPlant });
      await issue('TOOL_LABEL', 'MOLD', a.mold_id, 1, '2026-12-01T01:00:00Z', 'FAILED');
      await issue('TOOL_LABEL', 'MOLD', a.mold_id, 2, '2026-12-02T01:00:00Z', 'SUCCEEDED');
      await issue('TOOL_LABEL', 'MOLD', b.mold_id, 1, '2026-12-01T01:00:00Z', 'SUCCEEDED');
      await issue('TOOL_LABEL', 'MOLD', b.mold_id, 2, '2026-12-02T01:00:00Z', 'FAILED');
      await issue('TOOL_LABEL', 'MOLD', a2.mold_id, 1, '2026-12-02T01:00:00Z', null);
      // 다른 종류의 출력물은 금형 라벨이 아니다.
      await issue('IDENTIFICATION_TAG', 'MOLD', c.mold_id, 1, '2026-12-02T01:00:00Z', 'SUCCEEDED');
      const equipment = (key: string, extra: object = {}) => prisma.equipment.create({
        data: { plant_id: plant, equipment_code: `${PREFIX}-${key}`, equipment_name: key, status_code: 'IN_SERVICE', equipment_type_code: 'PRESS', ...extra },
      });
      await equipment('E-2');
      const first = await equipment('E-1');
      await equipment('E-STOP', { status_code: 'OUT_OF_SERVICE' });
      await equipment('E-OFF', { is_active: false });
      await issue('EQUIPMENT_LABEL', 'EQUIPMENT', first.equipment_id, 1, '2026-12-02T01:00:00Z', 'SUCCEEDED');
    });

    it('단말 공장의 쓰는 금형만 코드순으로, 마지막 인쇄가 실패한 것은 미발행으로 준다', async () => {
      const body = await list({});
      matchesContract('tool-label-targets', body);
      expect(body.items.map((row) => [row.code.slice(PREFIX.length + 1), row.labelState])).toEqual([
        ['M-A', 'PRINTED'], ['M-A2', 'PRINTED'], ['M-B', 'UNPRINTED'], ['M-C', 'UNPRINTED'],
      ]);
      expect(body.items[0]).toMatchObject({ typeCode: 'MOLD', cavityCount: 2, issueCount: 2, lastIssuedAt: '2026-12-02T01:00:00.000Z', lastPrintOutcome: 'SUCCEEDED' });
      expect(codes(await list({ labelState: 'UNPRINTED' }))).toEqual(['M-B', 'M-C']);
      expect(codes(await list({ labelState: 'PRINTED' }))).toEqual(['M-A', 'M-A2']);
    });

    it('글자는 코드 · 이름에서, 스캔한 코드는 정확히 같은 것만 찾고 미발행 건수는 그대로다', async () => {
      expect(codes(await list({ q: ' upper case ' }))).toEqual(['M-B']);
      expect(codes(await list({ q: 'm-a' }))).toEqual(['M-A', 'M-A2']);
      expect(codes(await list({ code: `${PREFIX}-m-a`.toLowerCase() }))).toEqual(['M-A']);
      expect(await list({ code: `${PREFIX}-M`, labelState: 'PRINTED' })).toMatchObject({ items: [], unprintedCount: 2 });
    });

    it('쪽을 나눠도 건수는 전체다', async () => {
      const second = await list({ page: 2, size: 3 });
      expect([codes(second), second.page.total, second.unprintedCount]).toEqual([['M-C'], 4, 2]);
    });

    it('설비는 가동 중인 것만이고 설비 라벨 기록을 본다', async () => {
      const body = await list({ targetTypeCode: 'EQUIPMENT' });
      matchesContract('tool-label-targets', body);
      expect(body.items.map((row) => [row.code.slice(PREFIX.length + 1), row.labelState])).toEqual([['E-1', 'PRINTED'], ['E-2', 'UNPRINTED']]);
      expect(body).toMatchObject({ unprintedCount: 1, items: [{ typeCode: 'PRESS', cavityCount: null }, {}] });
    });
  });

  describe('위치', () => {
    let [warehouse, foreignWarehouse] = [0n, 0n];
    const at: Record<string, bigint> = {};
    const list = async (query: object = {}): Promise<{ items: LocationRow[]; page: { total: number } }> => {
      const { body } = await get('location-label-targets', { warehouseId: Number(warehouse), ...query }).expect(200);
      if (!('page' in query)) expect(body.page.total).toBe(body.items.length);
      return body;
    };
    const short = (row: { locationCode: string }): string => row.locationCode.slice(`${PREFIX}-A-`.length);
    const codes = (body: { items: LocationRow[] }): string[] => body.items.map((row) => short(row.location));

    beforeAll(async () => {
      const main = await fx.warehouse(plant, 'A', 'MATERIAL');
      warehouse = main.warehouseId;
      at['01'] = main.locationId;
      foreignWarehouse = (await fx.warehouse(foreignPlant, 'F', 'MATERIAL')).warehouseId;
      await prisma.location.deleteMany({ where: { warehouse_id: warehouse, NOT: { system_role_code: null } } });
      const add = async (key: string, level: string, parent: string | null, extra: object = {}): Promise<void> => {
        at[key] = (await prisma.location.create({ data: {
          warehouse_id: warehouse, location_code: `${PREFIX}-A-${key}`, location_name: key, location_level_code: level,
          parent_location_id: parent === null ? null : at[parent], ...extra,
        } })).location_id;
      };
      await add('Z2', 'ZONE', null);
      await add('Z2-R1', 'RACK', 'Z2', { is_active: false }); // 사용 중인 것만 보면 Z2 가 맨 아래다
      await add('Z1', 'ZONE', null);
      await add('Z1-R1', 'RACK', 'Z1');
      for (const [key, extra] of [['L10', {}], ['L02', {}], ['L03', { is_active: false }], ['L04', { is_deleted: true }]] as const) await add(`Z1-R1-${key}`, 'LEVEL', 'Z1-R1', extra);
      // 공장은 UTC+7 — 12-10 17:00Z 가 12-11 0시다.
      await issue('LOCATION_LABEL', 'LOCATION', at['Z1-R1-L02'], 1, '2026-12-10T16:59:59Z', 'SUCCEEDED');
      await issue('LOCATION_LABEL', 'LOCATION', at['Z1-R1-L10'], 1, '2026-12-01T00:00:00Z', 'SUCCEEDED');
      await issue('LOCATION_LABEL', 'LOCATION', at['Z1-R1-L10'], 2, '2026-12-10T17:00:00Z', 'FAILED');
    });

    it('사용 중 · 사용 중지 · 전체의 맨 아래 위치를 자리 순서로 준다', async () => {
      const body = await list();
      matchesContract('location-label-targets', body);
      expect(codes(body)).toEqual(['01', 'Z2', 'Z1-R1-L02', 'Z1-R1-L10']);
      expect(body.items[3]).toMatchObject({ zone: { locationCode: `${PREFIX}-A-Z1` }, rack: { locationCode: `${PREFIX}-A-Z1-R1` }, level: '10', issueCount: 2, lastPrintOutcome: 'FAILED' });
      expect(codes(await list({ usage: 'INACTIVE' }))).toEqual(['Z1-R1-L03', 'Z2-R1']);
      const all = await list({ usage: 'ALL' });
      expect(all.items.map((row) => [short(row.location), row.location.isActive])).toEqual(
        [['01', true], ['Z1-R1-L02', true], ['Z1-R1-L03', false], ['Z1-R1-L10', true], ['Z2-R1', false]],
      );
    });

    it('미발행은 한 번도 안 찍은 위치만 — 인쇄가 실패한 위치는 발행함이다', async () => {
      expect(codes(await list({ labelState: 'UNPRINTED' }))).toEqual(['01', 'Z2']);
      expect(codes(await list({ labelState: 'PRINTED' }))).toEqual(['Z1-R1-L02', 'Z1-R1-L10']);
    });

    it('마지막 발행일은 공장 현지 날짜로 양 끝을 넣어 거른다', async () => {
      expect(codes(await list({ lastIssuedDateTo: '2026-12-10' }))).toEqual(['Z1-R1-L02']);
      expect(codes(await list({ lastIssuedDateFrom: '2026-12-11' }))).toEqual(['Z1-R1-L10']);
      expect(codes(await list({ lastIssuedDateFrom: '2026-12-10', lastIssuedDateTo: '2026-12-11' }))).toEqual(['Z1-R1-L02', 'Z1-R1-L10']);
      expect(codes(await list({ lastIssuedDateFrom: '2026-12-01', lastIssuedDateTo: '2026-12-01' }))).toEqual([]);
    });

    it('범위 · 검색 · 쪽이 함께 걸리고, 구역 건수는 그 범위의 목록과 같다', async () => {
      expect(codes(await list({ unzoned: true }))).toEqual(['01', 'Z2']);
      expect(codes(await list({ q: 'l10', scopeLocationId: Number(at.Z1) }))).toEqual(['Z1-R1-L10']);
      const second = await list({ page: 2, size: 3 });
      expect([codes(second), second.page.total]).toEqual([['Z1-R1-L10'], 4]);
      await get('location-label-targets', { warehouseId: Number(warehouse), scopeLocationId: Number(at.Z1), unzoned: true }).expect(400);
      for (const usage of ['ACTIVE', 'INACTIVE', 'ALL']) {
        const { body } = await get('location-label-zones', { warehouseId: Number(warehouse), usage }).expect(200);
        matchesContract('location-label-zones', body);
        expect(body.locationCount).toBe((await list({ usage })).page.total);
        expect(body.items.length).toBeGreaterThan(0);
        for (const { zone, locationCount } of body.items) expect((await list({ usage, scopeLocationId: zone.locationId })).page.total).toBe(locationCount);
      }
    });

    it('다른 공장의 창고와 위치는 401 이다', async () => {
      const foreign = await prisma.location.findFirstOrThrow({ where: { warehouse_id: foreignWarehouse } });
      for (const path of ['location-label-targets', 'location-label-zones']) await get(path, { warehouseId: Number(foreignWarehouse) }).expect(401);
      await get('location-label-targets', { warehouseId: Number(warehouse), scopeLocationId: Number(foreign.location_id) }).expect(401);
    });
  });

  it('POP 단말만 읽는다 — PDA 는 401, 계정은 403 이다', async () => {
    const { warehouse_id: warehouseId } = await prisma.warehouse.findFirstOrThrow({ where: { plant_id: plant } });
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.createMany({ data: ['P-05-03', 'P-06-01'].map((code) => ({ role_id: role.role_id, permission_code: code })) });
    for (const [path, query] of [['tool-label-targets', { targetTypeCode: 'MOLD' }], ['location-label-targets', { warehouseId: Number(warehouseId) }], ['location-label-zones', { warehouseId: Number(warehouseId) }]] as const) {
      await get(path, query, 'PDA').expect(401);
      await request(app.getHttpServer()).get(`/api/app/${path}`).query(query).set('Cookie', fx.cookie).expect(403);
    }
  });
});
