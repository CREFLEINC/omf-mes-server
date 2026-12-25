/**
 * 생산 창고 OQC 가 채운 제품의 계보(사용자 결정 2026-12-25)와 뺀 불량을 모은 LOT 의 계보(2026-12-26) — GET /trace/forward-tree · /trace/backward-tree.
 *   자재 A → W/O A → 준 LOT D(재고 없음 — 모두 줬다) → 받은 LOT R(W/O B, 자재 B) · N(재고 직접 등록) → 고객 X · Y 출하
 *   자재 C → W/O C → 준 LOT C1 → R (취소한 판정) · P ⇄ Q 는 서로 채워 줬다
 *   W/O G 의 LOT G1 · G2 · G3(자재 G1M · G2M · G3M)에서 뺀 불량이 불량 LOT 하나에 모였고, G3 의 판정은 취소했다
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Body, TraceTreeFixture, conformsTo, dropTraceUser, traceLogin } from './support/trace-tree-fixture';

const PREFIX = 'TORE2E';
const DAY = '2026-12-20';
const USER = `${PREFIX}-user`;
const at = TraceTreeFixture.at;

describe('OQC 채우기 계보 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: TraceTreeFixture;
  let cookie: string[];
  const ids: Record<string, bigint> = {};
  let seq = 0;
  let pool: bigint;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new TraceTreeFixture(prisma, PREFIX);
    await cleanup();
    await fx.setup();
    for (const [name, lot] of [['A', 'D'], ['B', 'R'], ['C', 'C1'], ['E', 'P'], ['F', 'Q']]) {
      const [material, order] = [await fx.lot(name, fx.ids.mat), await fx.workOrder(name, fx.ids.fg)];
      ids[name] = material;
      ids[lot] = await fx.productionLot(lot, fx.ids.fg, order);
      await fx.consume(order, material, 10, at(DAY, 9));
      await fx.produce(order, ids[lot], 100, at(DAY, 10), [material]);
    }
    ids.N = await fx.lot('N', fx.ids.fg, { type: 'PRODUCTION', source: 'STOCK_DIRECT_REGISTRATION' });
    await refill('R', [['D', fx.ids.plantLocation, 1], ['D', fx.ids.otherPlantLocation, 2]]);
    await refill('N', [['D', fx.ids.plantLocation, 4]]);
    await refill('R', [['C1', fx.ids.plantLocation, 5]], 'CANCELLED');
    const order = await fx.workOrder('G', fx.ids.fg);
    for (const lot of ['G1', 'G2', 'G3']) {
      ids[`${lot}M`] = await fx.lot(`${lot}M`, fx.ids.mat);
      ids[lot] = await fx.productionLot(lot, fx.ids.fg, order);
      await fx.consume(order, ids[`${lot}M`], 10, at(DAY, 9));
      await fx.produce(order, ids[lot], 100, at(DAY, 10), [ids[`${lot}M`]]);
    }
    pool = await remove('G1', 2);
    await remove('G2', 4, { into: pool });
    await remove('G3', 3, { into: pool, status: 'CANCELLED' });
    await refill('P', [['Q', fx.ids.plantLocation, 1]]);
    await refill('Q', [['P', fx.ids.plantLocation, 1]]);
    await fx.ship('SH-R', fx.ids.customerX, at(DAY, 15), [{ lot: ids.R, qty: 100 }]);
    await fx.ship('SH-N', fx.ids.customerY, at(DAY, 15), [{ lot: ids.N, qty: 100 }]);
    cookie = await traceLogin(app, prisma, USER, ['W-02-13', 'W-02-14']);
  }, 120_000);

  afterAll(async () => {
    await cleanup();
    await dropTraceUser(prisma, USER);
    await app.close();
  });

  async function cleanup(): Promise<void> {
    const mine = { inspection_result_no: { startsWith: `${PREFIX}-` } };
    await prisma.lot_oqc_refill.deleteMany({ where: { lot_oqc_removal: { inspection_result: mine } } });
    await prisma.lot_oqc_removal.deleteMany({ where: { inspection_result: mine } });
    await prisma.inspection_result.deleteMany({ where: mine });
    await prisma.inspection_request.deleteMany({ where: { inspection_request_no: { startsWith: `${PREFIX}-` } } });
    await fx.cleanup();
  }

  /** `judged` 의 OQC 합격이 불량을 빼고 `sources` 의 제품으로 채운 기록. */
  const refill = (judged: string, sources: [string, bigint, number][], status?: string) =>
    remove(judged, sources.reduce((sum, [, , part]) => sum + part, 0), { sources, status });

  /** `judged` 의 OQC 합격이 불량을 뺀 기록 — `into` 가 있으면 그 불량 LOT 에 더한다. */
  async function remove(
    judged: string, qty: number, { into, sources = [], status = 'CONFIRMED' }: { into?: bigint; sources?: [string, bigint, number][]; status?: string } = {},
  ): Promise<bigint> {
    seq += 1;
    const no = fx.no(`OQ-${seq}`);
    const lot_id = ids[judged];
    const defect_lot_id = into ?? await fx.split(lot_id, `${judged}-X${seq}`, qty, at(DAY, 11), 'OQC_REMOVAL_SPLIT');
    const requested = await prisma.inspection_request.create({ data: {
      inspection_request_no: no, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: lot_id, lot_id, item_id: fx.ids.fg, uom_id: fx.ids.uom,
      target_qty: 100, status_code: status === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED', requested_at: at(DAY, 11),
    } });
    const result = await prisma.inspection_result.create({ data: {
      inspection_result_no: no, inspection_request_id: requested.inspection_request_id, inspection_round: 1, inspected_qty: 100, accepted_qty: 100, uom_id: fx.ids.uom,
      overall_judgment_code: 'ACCEPTED', inspector_id: fx.ids.worker, inspected_at: at(DAY, 11), confirmed_at: at(DAY, 11), status_code: status, idempotency_key: no,
    } });
    await prisma.lot_oqc_removal.create({ data: {
      inspection_result_id: result.inspection_result_id, lot_id, defect_lot_id,
      location_id: fx.ids.plantLocation, removed_qty: qty, uom_id: fx.ids.uom,
      lot_oqc_refill: { create: sources.map(([source, location, part]) => ({ source_lot_id: ids[source], source_location_id: location, refill_qty: part })) },
    } });
    return defect_lot_id;
  }

  async function tree(path: 'forward-tree' | 'backward-tree', lot: string | bigint): Promise<Body> {
    const { body } = await request(app.getHttpServer()).get(`/api/trace/${path}`).query({ plantId: Number(fx.ids.plant), lotId: Number(typeof lot === 'bigint' ? lot : ids[lot]) }).set('Cookie', cookie).expect(200);
    conformsTo(`/trace/${path}`, 'get', body);
    return body;
  }
  const refills = (body: Body) => (body.edges as Body[]).filter((edge) => String(edge.kind).startsWith('REFILL')).map((edge) => [edge.from, edge.kind, edge.to, edge.qty, edge.basis]);
  const splits = (body: Body) => (body.edges as Body[]).filter((edge) => String(edge.kind).startsWith('SPLIT')).map((edge) => [edge.from, edge.kind, edge.to, edge.qty]);
  const key = (lot: string) => `L:${ids[lot]}`;
  const ends = (body: Body) => (body.endRows as Body[]).map((row) => row.lot.lotNo.replace(`${PREFIX}-`, ''));

  it('정방향 — 자재 A 는 제품을 준 LOT 을 지나 받은 LOT 과 그 고객까지 이어진다', async () => {
    const body = await tree('forward-tree', 'A');
    expect(refills(body)).toEqual([[key('D'), 'REFILL', key('R'), 3, 'RECORDED'], [key('D'), 'REFILL', key('N'), 4, 'RECORDED']]);
    // 모두 준 LOT D 는 끝이 아니고, W/O 없이 등록한 LOT N 은 끝이다.
    expect(ends(body)).toEqual(expect.arrayContaining(['R', 'N']));
    expect(ends(body)).not.toContain('D');
    const rows = Object.fromEntries((body.endRows as Body[]).map((row) => [row.lot.lotNo, row]));
    expect(rows[fx.no('R')]).toMatchObject({ fate: 'SHIPPED', viaWorkOrders: [fx.no('WO-A')] });
    expect(rows[fx.no('N')]).toMatchObject({ fate: 'SHIPPED', viaWorkOrders: [fx.no('WO-A')] });
    expect(body.summary.customerCount).toBe(2);
  });

  it('역방향 — 받은 LOT 은 자기 자재와 준 LOT 의 자재를 함께 보이고, 취소한 판정의 것은 없다', async () => {
    const body = await tree('backward-tree', 'R');
    expect(refills(body)).toEqual([[key('R'), 'REFILL_FROM', key('D'), 3, 'RECORDED']]);
    expect(ends(body)).toEqual(['A', 'B']);
    expect(refills(await tree('forward-tree', 'C'))).toEqual([]);
  });

  it('서로 채워 준 두 LOT 도 끝난다 — 줄이 양쪽으로 하나씩이다', async () => {
    const [forward, backward] = [await tree('forward-tree', 'E'), await tree('backward-tree', 'P')];
    expect(refills(forward)).toEqual([[key('P'), 'REFILL', key('Q'), 1, 'RECORDED'], [key('Q'), 'REFILL', key('P'), 1, 'RECORDED']]);
    expect(refills(backward)).toEqual([[key('P'), 'REFILL_FROM', key('Q'), 1, 'RECORDED'], [key('Q'), 'REFILL_FROM', key('P'), 1, 'RECORDED']]);
    expect(ends(backward)).toEqual(['E', 'F']);
  });

  it('뺀 불량을 모은 LOT — 역방향은 뺀 LOT 모두와 그 자재로, 정방향은 어느 LOT 에서든 불량 LOT 으로 이어진다. 취소한 판정은 없다', async () => {
    const defect = `L:${pool}`;
    const backward = await tree('backward-tree', pool);
    expect(splits(backward)).toEqual([[defect, 'SPLIT_FROM', key('G1'), 2], [defect, 'SPLIT_FROM', key('G2'), 4]]);
    expect(ends(backward)).toEqual(['G1M', 'G2M']);
    expect(splits(await tree('forward-tree', 'G1M'))).toEqual([[key('G1'), 'SPLIT', defect, 2]]);
    expect(splits(await tree('forward-tree', 'G2M'))).toEqual([[key('G2'), 'SPLIT', defect, 4]]);
    expect(splits(await tree('forward-tree', 'G3M'))).toEqual([]);
  });

  it('판정을 모두 취소한 불량 LOT 은 역방향에서 처음 뺀 LOT 을 보이고, 정방향에는 나오지 않는다', async () => {
    const voided = await remove('C1', 5, { status: 'CANCELLED' });
    expect(splits(await tree('backward-tree', voided))).toEqual([[`L:${voided}`, 'SPLIT_FROM', key('C1'), 5]]);
    expect(splits(await tree('forward-tree', 'C')).some(([, , to]) => to === `L:${voided}`)).toBe(false);
    // 처음 뺀 판정만 취소했으면 남은 LOT 만 잇는다.
    await remove('D', 1, { into: voided });
    expect(splits(await tree('backward-tree', voided))).toEqual([[`L:${voided}`, 'SPLIT_FROM', key('D'), 1]]);
  });
});
