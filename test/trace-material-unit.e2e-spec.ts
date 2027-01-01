/**
 * 자재를 입고 단위로 묶어 보는 추적(`groupBy=INBOUND` · 사용자 결정 2027-01-01).
 *
 *   입하 LOT IL-1(공급사 S·SUP-1): 봉지 B1(100)·B2(100), B1 → 소포장 B1-S1(30)·B1-S2(20, 불량·보류)·B1-S3(폐번)
 *   직접 등록 REG-1: 봉지 R1·R2·R3(각 10) · 입하도 등록도 없는 X
 *   W/O 1: B1-S1 30 + B2 40 + R1 10 + R2 10 + X 5 → 완제품 P1(고객 X 출하)
 *   W/O 2: B2 10 → 완제품 P2(재고)
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Workbook } from 'exceljs';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Body, TraceTreeFixture, conformsTo, dropTraceUser, traceLogin } from './support/trace-tree-fixture';

const PREFIX = 'TMUE2E';
const USER = `${PREFIX}-user`;
const at = TraceTreeFixture.at;

describe('자재를 입고 단위로 묶는 추적 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: TraceTreeFixture;
  let cookie: string[];
  const lot: Record<string, bigint> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new TraceTreeFixture(prisma, PREFIX);
    await fx.cleanup();
    await fx.setup();
    await seed();
    cookie = await traceLogin(app, prisma, USER, ['W-02-13', 'W-02-14']);
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await dropTraceUser(prisma, USER);
    await app.close();
  });

  async function seed(): Promise<void> {
    const { mat, mat2, fg, supplierS, customerX } = fx.ids;
    const inbound = await fx.inboundLot('IL-1', mat, supplierS, '2026-09-01', at('2026-09-01'));
    lot.b1 = await fx.lot('B1', mat, { inboundLotId: inbound });
    lot.b2 = await fx.lot('B2', mat, { inboundLotId: inbound });
    await fx.supplierLotNo(lot.b1, `${PREFIX}-SUP-1`, supplierS);
    await fx.supplierLotNo(lot.b2, `${PREFIX}-SUP-1`, supplierS);
    lot.b1s1 = await fx.split(lot.b1, 'B1-S1', 30, at('2026-09-02'), 'GOODS_ISSUE_SPLIT');
    lot.b1s2 = await fx.split(lot.b1, 'B1-S2', 20, at('2026-09-02'), 'GOODS_ISSUE_SPLIT');
    await prisma.lot.update({ where: { lot_id: lot.b1s2 }, data: { status_code: 'DEFECTIVE' } });
    await prisma.lot_hold.create({ data: { lot_id: lot.b1s2, reason_code: 'QUALITY', status_code: 'HOLD', held_at: at('2026-09-02'), held_worker_id: fx.ids.worker } });
    const merged = await fx.split(lot.b1, 'B1-S3', 5, at('2026-09-02'), 'GOODS_ISSUE_SPLIT');
    await prisma.lot.update({ where: { lot_id: merged }, data: { lifecycle_status_code: 'VOIDED' } });
    const registration = await fx.registration('REG-1', mat2, 30);
    for (const no of ['R1', 'R2', 'R3']) lot[no.toLowerCase()] = await fx.lot(no, mat2, { source: 'STOCK_DIRECT_REGISTRATION', sourceId: registration, qty: 10 });
    lot.x = await fx.lot('X', mat2);

    const wo1 = await fx.workOrder('1', fg);
    await fx.consume(wo1, lot.b1s1, 30, at('2026-09-03', 8));
    await fx.consume(wo1, lot.r1, 10, at('2026-09-03', 9));
    await fx.consume(wo1, lot.r2, 10, at('2026-09-03', 10));
    await fx.consume(wo1, lot.b2, 40, at('2026-09-03', 11));
    await fx.consume(wo1, lot.x, 5, at('2026-09-03', 7));
    lot.p1 = await fx.productionLot('P1', fg, wo1);
    await fx.produce(wo1, lot.p1, 100, at('2026-09-03', 12), [lot.b1s1, lot.b2, lot.r1, lot.r2, lot.x]);
    await fx.ship('SH-1', customerX, at('2026-09-05'), [{ lot: lot.p1, qty: 100 }]);
    const wo2 = await fx.workOrder('2', fg);
    await fx.consume(wo2, lot.b2, 10, at('2026-09-04', 8));
    lot.p2 = await fx.productionLot('P2', fg, wo2);
    for (const [lotId, qty] of [[lot.b1, 45], [lot.b2, 50], [lot.b1s2, 20]] as const) await fx.stock(lotId, qty);
    await fx.produce(wo2, lot.p2, 20, at('2026-09-04', 9), [lot.b2]);
  }

  const get = async (path: string, query: Record<string, string | number>): Promise<Body> => {
    const body = (await request(app.getHttpServer()).get(`/api/trace/${path}`).query({ plantId: Number(fx.ids.plant), ...query }).set('Cookie', cookie).expect(200)).body as Body;
    conformsTo(`/trace/${path}`, 'get', body);
    return body;
  };
  const units = (rows: Body[]) => rows.map((row) => (row.materialUnit?.unitNo as string | undefined)?.replace(`${PREFIX}-`, ''));
  const INBOUND = { groupBy: 'INBOUND' };
  const IL1 = { kind: 'INBOUND_LOT', unitNo: `${PREFIX}-IL-1`, lotCount: 4, heldLotCount: 1, statuses: [{ statusCode: 'DEFECTIVE', lotCount: 1 }, { statusCode: 'NORMAL', lotCount: 3 }] };

  describe('목록', () => {
    it('최근 목록은 묶음마다 한 줄 — 입하 LOT·등록 번호·원래 LOT, 날짜는 묶음의 마지막 투입', async () => {
      const body = await get('material-trace-lots', INBOUND);
      expect(units(body.items)).toEqual(['IL-1', 'REG-1', 'X']);
      expect(body.page.total).toBe(3);
      expect(body.items[0]).toMatchObject({ lot: { lotId: Number(lot.b1) }, qty: 200, materialUnit: IL1, partner: { code: `${PREFIX}-SUP-S` }, sortDate: at('2026-09-04', 8).toISOString() });
      expect(body.items[1]).toMatchObject({ qty: 30, materialUnit: { kind: 'DIRECT_REGISTRATION', lotCount: 3 }, sortDate: at('2026-09-03', 10).toISOString() });
      expect(body.items[2]).toMatchObject({ materialUnit: { kind: 'LOT', lotCount: 1 } });
    });

    it('공급사 + 입하일 조건도 묶음으로 세고, groupBy 가 없으면 봉지마다 한 줄이며 materialUnit 이 없다', async () => {
      const query = { partnerId: Number(fx.ids.supplierS), dateFrom: '2026-09-01', dateTo: '2026-09-01' };
      const grouped = await get('material-trace-lots', { ...query, ...INBOUND });
      expect(units(grouped.items)).toEqual(['IL-1']);
      expect(grouped.page.total).toBe(1);
      const plain = await get('material-trace-lots', query);
      expect(plain.page.total).toBe(2);
      expect(plain.items.every((row: Body) => !('materialUnit' in row))).toBe(true);
    });
  });

  describe('번호 찾기', () => {
    it.each([['B1-S2', 'MATERIAL_LOT_NO', 'IL-1'], ['IL-1', 'INBOUND_LOT_NO', 'IL-1'], ['SUP-1', 'SUPPLIER_LOT_NO', 'IL-1'],
      ['R3', 'MATERIAL_LOT_NO', 'REG-1'], ['REG-1', 'DIRECT_REGISTRATION_NO', 'REG-1']])('%s 로 찾아도 그 묶음 한 줄이다', async (q, matchedBy, unitNo) => {
      const body = await get('trace-starts', { direction: 'FORWARD', q: `${PREFIX}-${q}`, ...INBOUND });
      expect(body.matches).toHaveLength(1);
      expect(body.matches[0]).toMatchObject({ matchedBy, truncated: false });
      expect(units(body.matches[0].lots)).toEqual([unitNo]);
      expect(body.matches[0].lots[0].sortDate).toBe((unitNo === 'IL-1' ? at('2026-09-04', 8) : at('2026-09-03', 10)).toISOString());
    });

    it('등록 번호는 묶지 않으면 찾지 않는다', async () => {
      expect((await get('trace-starts', { direction: 'FORWARD', q: `${PREFIX}-REG-1` })).matches).toEqual([]);
    });
  });

  describe('정방향 계보', () => {
    it.each(['b2', 'b1s2'])('어느 봉지(%s)로 열어도 묶음 전체가 간 제품과 남은 재고가 나온다', async (from) => {
      const body = await get('forward-tree', { lotId: Number(lot[from]), ...INBOUND });
      const root = body.nodes.find((node: Body) => node.nodeKey === body.root);
      expect(root).toMatchObject({ kind: 'MATERIAL_UNIT', qty: 200, materialUnit: IL1, material: { inboundLotNo: `${PREFIX}-IL-1`, supplierLotNo: `${PREFIX}-SUP-1` } });
      expect(body.nodes.filter((node: Body) => ['MATERIAL_LOT', 'SPLIT_LOT'].includes(node.kind))).toEqual([]);
      expect(body.edges.filter((edge: Body) => edge.kind === 'SPLIT')).toEqual([]);
      const consumed = body.edges.filter((edge: Body) => edge.kind === 'CONSUMED');
      expect(consumed.map((edge: Body) => [edge.from, edge.qty, edge.materialUnit.lotCount])).toEqual(expect.arrayContaining([[body.root, 70, 2], [body.root, 10, 1]]));
      expect(consumed).toHaveLength(2);
      expect(consumed.find((edge: Body) => edge.qty === 70)).toMatchObject({ firstAt: at('2026-09-03', 8).toISOString(), lastAt: at('2026-09-03', 11).toISOString() });
      const stocked = body.edges.filter((edge: Body) => edge.kind === 'STOCKED' && edge.from === body.root);
      expect(stocked).toHaveLength(1);
      expect(stocked[0].qty).toBe(115);
      expect(body.nodes.find((node: Body) => node.nodeKey === stocked[0].to)).toMatchObject({ kind: 'STOCK', qty: 115 });
      expect(body.endRows.map((row: Body) => row.lot.lotNo)).toEqual([`${PREFIX}-P1`, `${PREFIX}-P2`]);
      expect(body.summary.lotCount).toBe(3);
      expect(body.limit.lotCount).toBe(3);
    });

    it('groupBy 가 없으면 고른 봉지가 간 제품만, 지금 항목 그대로다', async () => {
      const body = await get('forward-tree', { lotId: Number(lot.b1s1) });
      expect(body.endRows.map((row: Body) => row.lot.lotNo)).toEqual([`${PREFIX}-P1`]);
      expect(body.nodes.some((node: Body) => node.kind === 'MATERIAL_UNIT' || node.materialUnit !== undefined)).toBe(false);
    });
  });

  describe('역방향 계보', () => {
    it('투입 자재는 묶음 × W/O 한 줄 — 투입량 합, 넣은 봉지만 센다', async () => {
      const body = await get('backward-tree', { lotId: Number(lot.p1), ...INBOUND });
      expect(body.endRows.map((row: Body) => [row.materialUnit.unitNo.replace(`${PREFIX}-`, ''), row.consumedQty, row.materialUnit.lotCount, row.materialUnit.kind])).toEqual([
        ['IL-1', 70, 2, 'INBOUND_LOT'], ['REG-1', 20, 2, 'DIRECT_REGISTRATION'], ['X', 5, 1, 'LOT'],
      ]);
      expect(body.endRows[0]).toMatchObject({ supplier: { code: `${PREFIX}-SUP-S` }, inboundLot: { inboundLotNo: `${PREFIX}-IL-1` }, productLots: [`${PREFIX}-P1`] });
      expect(body.summary).toEqual({ rawLotCount: 3, supplierCount: 1, workOrderCount: 1, productLotCount: 1 });
      expect(body.edges.filter((edge: Body) => edge.kind === 'SPLIT_FROM')).toEqual([]);
      expect(body.nodes.find((node: Body) => node.materialUnit?.kind === 'INBOUND_LOT')).toMatchObject({ qty: 200, materialUnit: { lotCount: 2, heldLotCount: 0, statuses: [{ statusCode: 'NORMAL', lotCount: 2 }] } });
    });

    it('생산 LOT 은 묶지 않고, groupBy 가 없으면 봉지마다 한 줄이다', async () => {
      const grouped = await get('backward-tree', { lotId: Number(lot.p1), ...INBOUND });
      expect(grouped.nodes.find((node: Body) => node.nodeKey === grouped.root)).toMatchObject({ kind: 'PRODUCTION_LOT', lot: { lotNo: `${PREFIX}-P1` } });
      const plain = await get('backward-tree', { lotId: Number(lot.p1) });
      expect(plain.endRows).toHaveLength(5);
      expect(plain.endRows.every((row: Body) => !('materialUnit' in row))).toBe(true);
    });
  });

  describe('엑셀', () => {
    const sheets = async (path: string, lotIds: bigint[]): Promise<{ end: unknown[][]; lineage: unknown[][] }> => {
      const response = await request(app.getHttpServer()).post(`/api/trace/${path}`).set('Cookie', cookie)
        .send({ plantId: Number(fx.ids.plant), lotIds: lotIds.map(Number), language: 'ko', ...INBOUND })
        .buffer(true).parse((stream, done) => {
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => chunks.push(chunk));
          stream.on('end', () => done(null, Buffer.concat(chunks)));
        }).expect(200);
      const book = new Workbook();
      await book.xlsx.load(response.body as ArrayBuffer);
      const rows = (name: string) => {
        const found: unknown[][] = [];
        book.getWorksheet(name)?.eachRow((row, index) => { if (index > 1) found.push((row.values as unknown[]).slice(1)); });
        return found;
      };
      return { end: rows('최종 LOT'), lineage: rows('LOT 계보') };
    };
    const no = (value: string) => `${PREFIX}-${value}`;

    it('정방향 — 같은 묶음의 봉지 둘은 한 번만, 기준은 묶음 번호, 섞인 상태는 수로 적는다', async () => {
      const { end, lineage } = await sheets('forward-exports', [lot.b2, lot.b1s2]);
      expect(end.map((row) => [row[0], row[1]])).toEqual([[no('IL-1'), no('P1')], [no('IL-1'), no('P2')]]);
      expect(lineage[0].slice(0, 4)).toEqual([no('IL-1'), 0, '자재(입고 단위)', no('IL-1')]);
      expect(lineage[0][10]).toBe('불량 1, 정상 3');
      expect(lineage.filter((row) => row[2] === 'W/O · 공정 10').map((row) => row[10] ?? null)).toEqual([null, null]);
    });

    it('역방향 — 자재 줄이 화면 최종 줄과 같다', async () => {
      const { end, lineage } = await sheets('backward-exports', [lot.p1]);
      expect(end.map((row) => [row[1], row[10]])).toEqual([[no('IL-1'), 70], [no('REG-1'), 20], [no('X'), 5]]);
      expect(lineage.filter((row) => row[2] === '자재(입고 단위)').map((row) => [row[3], row[6]])).toEqual(expect.arrayContaining([[no('IL-1'), 70], [no('REG-1'), 20], [no('X'), 5]]));
    });
  });
});
