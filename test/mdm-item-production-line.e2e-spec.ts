/**
 * 품목-생산라인 연결. 라인 자동 지정(⑥)과 생산라인 관리의 「생산 품목」 탭이 읽는 기준정보다
 * (클라이언트 요청 item-production-line-link · 사용자 결정 2026-12-21).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { dropTraceUser, traceLogin } from './support/trace-tree-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const LOGIN_ID = 'e2e-itemline-probe';
const PREFIX = 'IPLINE';
const PATH = '/api/mdm/item-production-lines';
const CONTRACT = 'mdm-기준정보.json';

describe('품목-생산라인 연결 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let plantId: bigint;
  const item: Record<'A' | 'B' | 'C', bigint> = { A: 0n, B: 0n, C: 0n };
  let line1: bigint;
  let line2: bigint;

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
    for (const key of ['A', 'B', 'C'] as const) {
      item[key] = (await prisma.item.create({
        data: { item_code: `${PREFIX}-${key}`, item_name: `라인연결품목${key}`, item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id },
      })).item_id;
    }
    line1 = await makeLine('OP1');
    line2 = await makeLine('OP2');
    // OP1: B(기본·10) · A(100) · C(중지). OP2: A(기본).
    await link(item.A, line1, {});
    await link(item.A, line2, { is_default: true });
    await link(item.B, line1, { is_default: true, priority_no: 10 });
    await link(item.C, line1, { is_active: false });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 라인 조건으로 거르면 그 라인의 사용 중 품목만 기본 → 우선순위 순으로 온다', async () => {
    const response = await list({ productionLineId: line1 });
    expect(contractValidator(CONTRACT, 'GET /mdm/item-production-lines')(response.body)).toBe(true);
    expect(response.body.items.map((row: { itemCode: string }) => row.itemCode)).toEqual([`${PREFIX}-B`, `${PREFIX}-A`]);
    expect(response.body.items[0]).toMatchObject({
      itemName: '라인연결품목B', lineCode: `${PREFIX}-OP1`, lineName: '라인OP1', nameVi: 'Dây chuyền OP1',
      isDefault: true, priorityNo: 10, isActive: true, remarks: null, versionNo: 1,
    });
    expect(response.body.page).toMatchObject({ page: 1, total: 2 });
  });

  it('⭐ 사용 중지한 연결은 includeInactive 로 보인다', async () => {
    const response = await list({ productionLineId: line1, includeInactive: true });
    expect(response.body.items.map((row: { itemCode: string; isActive: boolean }) => [row.itemCode, row.isActive]))
      .toEqual([[`${PREFIX}-B`, true], [`${PREFIX}-A`, true], [`${PREFIX}-C`, false]]);
  });

  it('⭐ 품목 조건으로 거르면 그 품목이 이어진 라인이 기본부터 온다', async () => {
    const response = await list({ itemId: item.A });
    expect(response.body.items.map((row: { lineCode: string }) => row.lineCode)).toEqual([`${PREFIX}-OP2`, `${PREFIX}-OP1`]);
  });

  it('⛔ 사용 중인 기본 라인은 공장·품목마다 하나다 — DB 가 막는다', async () => {
    const line3 = await makeLine('OP3');
    await expect(link(item.A, line3, { is_default: true })).rejects.toMatchObject({ code: 'P2002' });
    // 중지한 연결은 기본이어도 막지 않는다 — 다시 켤 때 서버가 앞 기본을 내린다.
    await expect(link(item.A, line3, { is_default: true, is_active: false })).resolves.toBeDefined();
  });

  it('⭐ 설비 그룹 목록·상세의 itemCount 는 사용 중 연결만 센다', async () => {
    const detail = await request(app.getHttpServer()).get(`/api/mdm/equipment-groups/${line1}`).set('Cookie', cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /mdm/equipment-groups/{equipmentGroupId}')(detail.body)).toBe(true);
    expect(detail.body.equipmentGroup.itemCount).toBe(2);

    const groups = await request(app.getHttpServer()).get('/api/mdm/equipment-groups')
      .query({ plantId: String(plantId), q: PREFIX }).set('Cookie', cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /mdm/equipment-groups')(groups.body)).toBe(true);
    expect(groups.body.items.map((row: { groupCode: string; itemCount: number }) => [row.groupCode, row.itemCount]))
      .toEqual([[`${PREFIX}-OP1`, 2], [`${PREFIX}-OP2`, 1], [`${PREFIX}-OP3`, 0]]);
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  function list(query: Record<string, unknown>) {
    const params = Object.fromEntries(Object.entries({ plantId, ...query }).map(([k, v]) => [k, String(v)]));
    return request(app.getHttpServer()).get(PATH).query(params).set('Cookie', cookie).expect(200);
  }

  async function makeLine(suffix: string): Promise<bigint> {
    const line = await prisma.production_line.create({
      data: { plant_id: plantId, line_code: `${PREFIX}-${suffix}`, line_name: `라인${suffix}`, name_vi: `Dây chuyền ${suffix}` },
    });
    return line.production_line_id;
  }

  function link(itemId: bigint, lineId: bigint, extra: Partial<Prisma.item_production_lineUncheckedCreateInput>) {
    return prisma.item_production_line.create({ data: { plant_id: plantId, item_id: itemId, production_line_id: lineId, ...extra } });
  }

  async function cleanup(): Promise<void> {
    await prisma.item_production_line.deleteMany({ where: { item: { item_code: { startsWith: PREFIX } } } });
    await prisma.production_line.deleteMany({ where: { line_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await dropTraceUser(prisma, LOGIN_ID);
  }
});
