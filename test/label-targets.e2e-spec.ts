/** 라벨 발행 대상 목록 — POP 금형/설비 라벨(P-05-03) · 사용자 승인 2026-12-26. */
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

  it('POP 단말만 읽는다 — PDA 는 401, 계정은 403 이다', async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'P-05-03' } });
    const query = { targetTypeCode: 'MOLD' };
    await get('tool-label-targets', query, 'PDA').expect(401);
    await request(app.getHttpServer()).get('/api/app/tool-label-targets').query(query).set('Cookie', fx.cookie).expect(403);
  });
});
