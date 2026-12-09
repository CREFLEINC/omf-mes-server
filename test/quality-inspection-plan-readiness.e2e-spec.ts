/**
 * 검사 기준 준비 상태(사용자 결정 2026-12-09) — 출하작업지시 편성 전에 「OQC 검사 생략」될 품목을 알린다.
 * 판정은 편성(`prepareOqcRequests`)과 같은 함수라, 여기서는 그 함수가 세는 갈래가 응답 코드로 그대로 나오는지 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'IPRDY';
const PATH = '/api/quality/inspection-plans:readiness';
const DAY = '2026-12-09';

function validator() {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/mdm-기준정보.json'), 'utf8')) as object;
  const pointer = '/paths/~1quality~1inspection-plans:readiness/get/responses/200/content/application~1json/schema';
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('검사 기준 준비 상태 (e2e · 사용자 결정 2026-12-09)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const cookies: Record<string, string> = {};
  const validate = validator();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    for (const [name, permission] of [['shipping', 'W-04-01'], ['plans', 'W-06-02']] as const) {
      const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${name}`, user_name: PREFIX, status_code: 'EMPLOYED' } });
      const role = await prisma.role.create({ data: { role_code: `${PREFIX}-${name}`, role_name: PREFIX } });
      await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: permission } });
      await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
      cookies[name] = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(user.app_user_id), typ: 'session' })}`;
    }
  });

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await app.close();
    }
  });

  const get = (query: Record<string, string>, cookie = cookies.shipping) =>
    request(app.getHttpServer()).get(PATH).query(query).set('Cookie', cookie);

  it('품목마다 READY · MISSING · DEFAULT_SKIP · MULTIPLE — 편성이 세는 것만 센다 · 없는 품목도 MISSING · 같은 번호는 한 번', async () => {
    const ready = await item('READY');
    await plan(ready, { versions: [{ from: '2026-01-01' }] });
    // 엑셀 올리기가 앞 버전을 폐기하지 않아도 한 기준은 최신 하나로 센다(latestPerPlan).
    const superseded = await item('SUPERSEDED');
    await plan(superseded, { versions: [{ from: '2026-01-01' }, { from: '2026-06-01' }] });
    const skip = await item('SKIP');
    await plan(skip, { defaultSkip: true, versions: [{ from: '2026-01-01' }] });
    const multiple = await item('MULTI');
    await plan(multiple, { versions: [{ from: '2026-01-01' }] });
    await plan(multiple, { versions: [{ from: '2026-01-01' }] });
    // 하나도 세지 않는 넷 — 작성중 · 기간이 지난 버전 · 꺼진 기준 · 다른 유형(IQC).
    const none = await item('NONE');
    await plan(none, { versions: [{ from: '2026-01-01', status: 'DRAFT' }] });
    await plan(none, { versions: [{ from: '2026-01-01', to: '2026-12-08' }] });
    await plan(none, { active: false, versions: [{ from: '2026-01-01' }] });
    await plan(none, { type: 'IQC', versions: [{ from: '2026-01-01' }] });
    // 날짜가 아직 오지 않은 버전 — 그날에는 없다.
    const future = await item('FUTURE');
    await plan(future, { versions: [{ from: '2026-12-10' }] });

    const ids = [ready, superseded, skip, multiple, none, future, 999999999n, ready];
    const response = await get({ inspectionTypeCode: 'OQC', itemIds: ids.join(','), effectiveDate: DAY }).expect(200);
    expect(validate(response.body) ? [] : validate.errors).toEqual([]);
    const byItem = Object.fromEntries(
      (response.body.items as { itemId: number; readinessCode: string }[]).map((row) => [row.itemId, row.readinessCode]),
    );
    expect(response.body.items).toHaveLength(7);
    expect(byItem).toEqual({
      [Number(ready)]: 'READY',
      [Number(superseded)]: 'READY',
      [Number(skip)]: 'DEFAULT_SKIP',
      [Number(multiple)]: 'MULTIPLE',
      [Number(none)]: 'MISSING',
      [Number(future)]: 'MISSING',
      999999999: 'MISSING',
    });
  });

  it('⛔ 품목이 없거나 틀리거나 200개를 넘거나 · 날짜 형식이 틀리거나 · 유형이 OQC 가 아니면 400 · W-06-02 만 가진 사용자는 403', async () => {
    const base = { inspectionTypeCode: 'OQC', itemIds: '1', effectiveDate: DAY };
    const invalid: [Record<string, string>, string][] = [
      [{ inspectionTypeCode: 'OQC', effectiveDate: DAY }, 'itemIds'],
      [{ ...base, itemIds: '1,x' }, 'itemIds[1]'],
      [{ ...base, itemIds: Array.from({ length: 201 }, (_, i) => i + 1).join(',') }, 'itemIds'],
      [{ ...base, effectiveDate: '2026-12-9' }, 'effectiveDate'],
      [{ ...base, inspectionTypeCode: 'IQC' }, 'inspectionTypeCode'],
    ];
    for (const [query, field] of invalid) {
      const response = await get(query).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field })]);
    }
    await get({ ...base, itemIds: Array.from({ length: 200 }, (_, i) => i + 1).join(',') }).expect(200);
    await get(base, cookies.plans).expect(403);
  });

  let seq = 0;
  async function item(name: string): Promise<bigint> {
    const uom = await prisma.uom.findFirstOrThrow({ select: { uom_id: true } });
    const row = await prisma.item.create({
      data: { item_code: `${PREFIX}-${name}`, item_name: name, item_type_code: 'FINISHED', base_uom_id: uom.uom_id },
    });
    return row.item_id;
  }

  async function plan(
    itemId: bigint,
    options: { type?: string; active?: boolean; defaultSkip?: boolean; versions: { from: string; to?: string; status?: string }[] },
  ): Promise<void> {
    seq += 1;
    const header = await prisma.inspection_plan.create({
      data: {
        inspection_plan_code: `${PREFIX}-P${seq}`, inspection_plan_name: PREFIX, item_id: itemId,
        inspection_type_code: options.type ?? 'OQC', is_active: options.active ?? true, default_skip: options.defaultSkip ?? false,
      },
    });
    for (const [index, version] of options.versions.entries()) {
      await prisma.inspection_plan_version.create({
        data: {
          inspection_plan_id: header.inspection_plan_id, plan_version: index + 1,
          effective_from: new Date(`${version.from}T00:00:00.000Z`),
          effective_to: version.to === undefined ? null : new Date(`${version.to}T00:00:00.000Z`),
          sampling_method_code: 'FULL', inspection_frequency_code: 'EVERY_LOT', status_code: version.status ?? 'CONFIRMED',
        },
      });
    }
  }

  async function cleanup(): Promise<void> {
    const plans = `SELECT inspection_plan_id FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`;
    for (const sql of [
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (${plans})`,
      `DELETE FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
    const roles = { role_code: { startsWith: `${PREFIX}-` } };
    await prisma.user_role.deleteMany({ where: { role: roles } });
    await prisma.role_permission.deleteMany({ where: { role: roles } });
    await prisma.role.deleteMany({ where: roles });
    await prisma.app_user.deleteMany({ where: { login_id: { startsWith: `${PREFIX}-` } } });
  }
});
