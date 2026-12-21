/**
 * 품목-생산라인 연결 엑셀 일괄. 고객이 준 「라인별 생산 품목」 목록을 한 번에 넣는 길이다
 * (클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { dropTraceUser, traceLogin } from './support/trace-tree-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const LOGIN_ID = 'e2e-itemline-import';
const NOPERM_ID = 'e2e-itemline-import-noperm';
const PREFIX = 'IPLIMP';
const PATH = '/api/mdm/item-production-line-imports';
const CONTRACT = 'mdm-기준정보.json';

interface ResultLine {
  index: number;
  action: string | null;
  itemProductionLineId: number | null;
  errors: { field: string; code: string }[];
}

describe('품목-생산라인 연결 엑셀 일괄 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let plantId: bigint;
  const code = (suffix: string) => `${PREFIX}-${suffix}`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    cookie = await traceLogin(app, prisma, LOGIN_ID, ['W-05-12']);
    plantId = (await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } })).plant_id;
    const uom = await prisma.uom.findFirstOrThrow();
    for (const key of ['A', 'B']) {
      await prisma.item.create({ data: { item_code: code(key), item_name: `일괄품목${key}`, item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id } });
    }
    await prisma.item.create({ data: { item_code: code('OFF'), item_name: '중지품목', item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id, is_active: false } });
    for (const key of ['OP1', 'OP2']) {
      await prisma.production_line.create({ data: { plant_id: plantId, line_code: code(key), line_name: `라인${key}` } });
    }
    // 이미 있는 연결: A → OP1(기본).
    await prisma.item_production_line.create({
      data: { plant_id: plantId, item_id: await itemId('A'), production_line_id: await lineId('OP1'), is_default: true },
    });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 검사는 저장하지 않고 줄마다 CREATE · UPDATE · 오류를 돌려준다', async () => {
    const response = await send(':validate', [
      { lineCode: code('OP2'), itemCode: code('A'), isDefault: true },
      { lineCode: code('OP1'), itemCode: code('A'), priorityNo: 5 },
      { lineCode: code('OP9'), itemCode: code('B') },
      { lineCode: code('OP1'), itemCode: code('OFF') },
      { lineCode: ' ', itemCode: code('B'), priorityNo: -1 },
    ]).expect(200);
    expect(contractValidator(CONTRACT, 'POST /mdm/item-production-line-imports:validate')(response.body)).toBe(true);
    expect(response.body).toMatchObject({ lineCount: 5, errorLineCount: 3 });
    expect(summary(response.body.lines)).toEqual([
      ['CREATE', []], ['UPDATE', []], [null, ['lineCode:INVALID']], [null, ['itemCode:INVALID']], [null, ['lineCode:REQUIRED', 'priorityNo:RANGE']],
    ]);
    expect(response.body.lines.every((line: ResultLine) => line.itemProductionLineId === null)).toBe(true);
    expect(await prisma.item_production_line.count({ where: { item: { item_code: { startsWith: PREFIX } } } })).toBe(1);
  });

  it('⛔ 파일 안에서 같은 품목·라인이 겹치거나 같은 품목의 기본이 둘이면 뒤 줄이 오류다', async () => {
    const response = await send(':validate', [
      { lineCode: code('OP1'), itemCode: code('B'), isDefault: true },
      { lineCode: code('OP1'), itemCode: code('B') },
      { lineCode: code('OP2'), itemCode: code('B'), isDefault: true },
      // 사용 중지로 적은 기본은 세지 않는다 — 기본은 사용 중인 것만 하나다.
      { lineCode: code('OP2'), itemCode: code('A'), isDefault: true, isActive: false },
    ]).expect(200);
    expect(summary(response.body.lines)).toEqual([
      ['CREATE', []], [null, ['lineCode:UNIQUE_VIOLATION']], [null, ['isDefault:INVALID']], ['CREATE', []],
    ]);
  });

  it('⭐ 등록은 오류 없는 줄만 넣고, 이미 있는 연결은 고치고, 기본으로 적으면 앞 기본을 내린다', async () => {
    const response = await send('', [
      { lineCode: code('OP2'), itemCode: code('A'), isDefault: true, remarks: '고객 목록' },
      { lineCode: code('OP1'), itemCode: code('A'), priorityNo: 5 },
      { lineCode: code('OP9'), itemCode: code('B') },
      { lineCode: code('OP1'), itemCode: code('B') },
    ]).expect(200);
    expect(contractValidator(CONTRACT, 'POST /mdm/item-production-line-imports')(response.body)).toBe(true);
    expect(summary(response.body.lines)).toEqual([['CREATE', []], ['UPDATE', []], [null, ['lineCode:INVALID']], ['CREATE', []]]);
    expect(response.body.lines.map((line: ResultLine) => line.itemProductionLineId !== null)).toEqual([true, true, false, true]);

    const rows = await prisma.item_production_line.findMany({
      where: { item: { item_code: { startsWith: PREFIX } } },
      select: { item: { select: { item_code: true } }, production_line: { select: { line_code: true } }, is_default: true, priority_no: true, remarks: true },
      orderBy: { item_production_line_id: 'asc' },
    });
    expect(rows.map((row) => [row.item.item_code, row.production_line.line_code, row.is_default, row.priority_no, row.remarks])).toEqual([
      [code('A'), code('OP1'), false, 5, null],
      [code('A'), code('OP2'), true, 100, '고객 목록'],
      [code('B'), code('OP1'), false, 100, null],
    ]);
  });

  it('⛔ 권한이 없으면 검사도 403 이다', async () => {
    const noPerm = await traceLogin(app, prisma, NOPERM_ID, []);
    await request(app.getHttpServer()).post(`${PATH}:validate`).set('Cookie', noPerm)
      .send({ plantId: Number(plantId), lines: [{ lineCode: code('OP1'), itemCode: code('B') }] }).expect(403);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function send(suffix: '' | ':validate', lines: Record<string, unknown>[]) {
    return request(app.getHttpServer()).post(`${PATH}${suffix}`).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ plantId: Number(plantId), lines });
  }

  function summary(lines: ResultLine[]): [string | null, string[]][] {
    return lines.map((line) => [line.action, line.errors.map((error) => `${error.field}:${error.code}`)]);
  }

  async function itemId(suffix: string): Promise<bigint> {
    return (await prisma.item.findUniqueOrThrow({ where: { item_code: code(suffix) } })).item_id;
  }

  async function lineId(suffix: string): Promise<bigint> {
    return (await prisma.production_line.findFirstOrThrow({ where: { plant_id: plantId, line_code: code(suffix) } })).production_line_id;
  }

  async function cleanup(): Promise<void> {
    await prisma.item_production_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await dropTraceUser(prisma, LOGIN_ID);
    await dropTraceUser(prisma, NOPERM_ID);
  }
});
