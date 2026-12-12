/**
 * 피처 018 반제품 후보 — `GET /production/work-orders/{workOrderId}/wip-candidates` 가 같은 공장·품목·바로 앞 공정 공정 마스터의 반제품 LOT
 * 전체(다른 생산계획 포함, 정상·보류 없음·남은 > 0)를 생산일 순으로 내고, W/O 응답이 바로 앞 공정(`wipSourceOperation`)을 싣는다
 * (FR-009a·b · R-6 · K-3 · omf-all-around#365). 바탕은 `support/final-close-fixture.ts`.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('반제품 후보·앞 공정 (피처 018 S2, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let target: bigint;
  const lots: Record<'a1' | 'b1' | 'c1' | 'c2', string> = {} as never;
  let planAbc2No = '';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    // 후보는 품목·공정 마스터 전체를 보므로 실행마다 새 마스터(접두어)를 쓴다 — 앞 실행의 반제품이 섞이지 않게.
    fx = new FinalCloseFixture(app, prisma, `WIPC${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    planAbc2No = (await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: fx.wip.ids.planAbc2 } })).plan_no;
    await seed();
    target = (await fx.released('abc1_20', 100, 1)).workOrderId;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공정 W/O 하나 — 슬롯마다 실적 `qty` 를 `at` 에. */
  async function made(operation: 'abc1_10' | 'abc2_10' | 'oth_10' | 'abc1_20', qty: number, at: string, slots = 1) {
    const { workOrderId, slots: rows } = await fx.released(operation, qty, slots);
    for (const row of rows) await fx.result(workOrderId, row.lot_id, qty, at).expect(201);
    return rows;
  }

  async function seed(): Promise<void> {
    // 생산일은 공장 현지(하노이 UTC+7) — 11-21 18:30Z 는 11-22 다.
    lots.a1 = (await made('abc1_10', 30, '2026-11-20T01:00:00.000Z'))[0].lot_no;
    lots.b1 = (await made('abc2_10', 20, '2026-11-21T18:30:00.000Z'))[0].lot_no;
    const c = await made('abc1_10', 10, '2026-11-22T02:00:00.000Z', 2);
    [lots.c1, lots.c2] = [c[0].lot_no, c[1].lot_no];
    // 빠져야 하는 것 — 다 쓴 LOT · 불량 · 보류 · 다른 품목 · 다른 공정(공정 20) 반제품.
    const [spent] = await made('abc1_10', 10, '2026-11-22T03:00:00.000Z');
    const user = (await fx.released('abc2_20', 100, 1)).workOrderId;
    await fx.consume(user, { lotId: spent.lot_id, itemId: fx.wip.ids.itemAbc }, 10, '2026-11-22T04:00:00.000Z').expect(201);
    const [defective] = await made('abc1_10', 10, '2026-11-22T03:00:00.000Z');
    await prisma.lot.update({ where: { lot_id: defective.lot_id }, data: { status_code: 'DEFECTIVE' } });
    const [held] = await made('abc1_10', 10, '2026-11-22T03:00:00.000Z');
    await prisma.lot_hold.create({ data: {
      lot_id: held.lot_id, reason_code: 'SUSPECT', status_code: 'HELD', target_lot_status_code: 'NORMAL', held_at: new Date(), held_by: fx.wip.ids.userId,
    } });
    await made('oth_10', 10, '2026-11-22T03:00:00.000Z');
    await made('abc1_20', 10, '2026-11-22T03:00:00.000Z');
  }

  const candidates = (workOrderId: bigint, query: Record<string, string> = {}, cookie = fx.cookie) =>
    fx.http().get(`/api/production/work-orders/${workOrderId}/wip-candidates`).query(query).set('Cookie', cookie);
  const lotNos = (body: { items: { lotNo: string }[] }) => body.items.map((item) => item.lotNo);

  it('Q9·US5-1·FR-009b — 같은 품목·공정 10(공정 마스터) 반제품 전체(다른 계획 포함)가 생산일 내림차순, 다 쓴·불량·보류·다른 품목·다른 공정은 없다', async () => {
    const response = await candidates(target).expect(200);

    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/wip-candidates')(response.body)).toBe(true);
    expect(response.body.sourceOperation).toEqual({ operationSeq: 10, processCode: `${fx.prefix}-P10`, processName: '가공', processNameVi: 'Gia công' });
    // 같은 날(11-22)은 생산 순번 → LOT id 도 내림차순: C2(순번 2) · C1 · B1(먼저 만든 LOT).
    expect(lotNos(response.body)).toEqual([lots.c2, lots.c1, lots.b1, lots.a1]);
    expect(response.body.truncated).toBe(false);
    const b1 = response.body.items.find((item: { lotNo: string }) => item.lotNo === lots.b1);
    expect(b1).toMatchObject({ producedOn: '2026-11-22', productionPlanNo: planAbc2No, remainingQty: 20, uomCode: 'EA', workOrderNo: expect.any(String) });
    expect(response.body.items.find((item: { lotNo: string }) => item.lotNo === lots.a1)).toMatchObject({ producedOn: '2026-11-20', remainingQty: 30 });
  });

  it('Q26·US5-2 — sort=asc 는 오래된 LOT 먼저, producedOn 은 그 날만, US5-4 없는 날은 빈 목록', async () => {
    expect(lotNos((await candidates(target, { sort: 'asc' }).expect(200)).body)).toEqual([lots.a1, lots.b1, lots.c1, lots.c2]);
    expect(lotNos((await candidates(target, { producedOn: '2026-11-22' }).expect(200)).body)).toEqual([lots.c2, lots.c1, lots.b1]);
    expect((await candidates(target, { producedOn: '2026-10-01' }).expect(200)).body.items).toEqual([]);
  });

  it('Q27·US5-5·FR-009a — 첫 공정 W/O 는 sourceOperation null·items [], W/O 응답 wipSourceOperation 도 null · 공정 20 W/O 는 공정 10', async () => {
    const first = (await fx.released('abc1_10', 10, 1)).workOrderId;

    expect((await candidates(first).expect(200)).body).toEqual({
      workOrderId: Number(first), sourceOperation: null, items: [], truncated: false, inProcessItems: [], inProcessTruncated: false,
    });
    const detail = (id: bigint) => fx.http().get(`/api/production/work-orders/${id}`).set('Cookie', fx.cookie).expect(200);
    expect((await detail(first)).body.wipSourceOperation).toBeNull();
    expect((await detail(target)).body.wipSourceOperation).toEqual({ operationSeq: 10, processCode: `${fx.prefix}-P10`, processName: '가공', processNameVi: 'Gia công' });
    const list = await fx.http().get('/api/production/work-orders').query({ productionPlanId: Number(fx.wip.ids.planAbc1), size: 100 }).set('Cookie', fx.cookie).expect(200);
    const row = list.body.items.find((item: { workOrderId: number }) => item.workOrderId === Number(target));
    expect(row?.wipSourceOperation).toEqual({ operationSeq: 10, processCode: `${fx.prefix}-P10`, processName: '가공', processNameVi: 'Gia công' });
  });

  it('R-6 — 관리웹 W-02-05 계정과 그 W/O 공정(P20)의 「자재 투입」 POP 은 읽고, 다른 공정·다른 기능 POP 은 범위 밖 401(단말 읽기 규칙)', async () => {
    await candidates(target, {}, fx.plainCookie).expect(200);
    const n = fx.wip.next();
    const input = await fx.pop(`C20-${n}`, { can_input_material: true }, fx.wip.ids.p20);
    expect(lotNos((await fx.asPop(fx.http().get(`/api/production/work-orders/${target}/wip-candidates`), input).expect(200)).body)).toHaveLength(4);
    const start = await fx.pop(`S20-${n}`, { can_start_work: true }, fx.wip.ids.p20);
    await fx.asPop(fx.http().get(`/api/production/work-orders/${target}/wip-candidates`), start).expect(401);
    const other = await fx.pop(`C10-${n}`, { can_input_material: true });
    await fx.asPop(fx.http().get(`/api/production/work-orders/${target}/wip-candidates`), other).expect(401);
  });

  it('Q32·K-3 — 바로 앞 공정이 외주면 sourceOperation null(대조·후보 없음)', async () => {
    await prisma.routing_operation.update({ where: { routing_operation_id: fx.wip.operations.oth_10 }, data: { is_subcontract: true } });
    const oth20 = (await fx.released('oth_20', 10, 1)).workOrderId;

    expect((await candidates(oth20).expect(200)).body).toMatchObject({ sourceOperation: null, items: [] });
    expect((await fx.http().get(`/api/production/work-orders/${oth20}`).set('Cookie', fx.cookie).expect(200)).body.wipSourceOperation).toBeNull();
  });
});
