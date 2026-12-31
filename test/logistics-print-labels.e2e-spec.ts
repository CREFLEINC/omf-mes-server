/**
 * 출고 LOT 라벨 통합 목록 `GET /logistics/print-labels`(창고 POP PC 모드 · 사용자 승인 2026-12-26).
 * 줄마다의 내용과 미발행 판정은 세 목록의 e2e 가 본다 — 여기서는 합치기 · 거르기 · 순서 · 건수 · 봉지 번호를 본다.
 *
 * 창고 하나(시각은 공장 UTC+7):
 *   분할: BOX(라벨 뒤 봉지 셋을 떼어 냄 · 잔량) → S1 · S2 · S10 / 묶음: 두 LOT 을 한 출고로 / 직접 등록: D1(위치 02) · D2(위치 01) · D3(라벨 뒤 봉지 D3S 를 떼어 냄)
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialReturnFixture, MR_PREFIX, TerminalSession } from './support/material-return-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const SPEC = '0.5Tx120x80';

interface Item { item: { itemSpec: string | null } }
interface Label {
  kind: string; labelState: string; splitNo: number | null; siblingLotIds: number[]; groupQty: number | null;
  split: (Item & { lotId: number; lotNo: string; qty: number }) | null; bundle: (Item & { labelLineId: number; labelLineNo: number; goodsIssueNo: string }) | null; direct: (Item & { lotId: number; lotNo: string }) | null;
}
interface Listing { items: Label[]; page: { total: number }; kindCounts: { split: number; bundle: number; direct: number }; otherStateTotal: number | null }

describe('출고 LOT 라벨 통합 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialReturnFixture;
  let pop: TerminalSession;
  let warehouse = 0n;
  let name = '';
  const lots: Record<string, bigint> = {};
  const at: Record<string, bigint> = {};
  let bundle = { lineId: 0n, qr: '', no: '' };

  const get = (query: object = {}, session = pop): request.Test => fx.as(fx.http().get('/api/logistics/print-labels').query(query), session);
  const list = async (query: object = {}): Promise<Listing> => {
    const { body } = await get(query).expect(200);
    const matches = contractValidator('logistics-01자재창고.json', 'GET /logistics/print-labels');
    expect(matches(body) || matches.errors).toBe(true);
    return body as Listing;
  };
  const keys = (body: Listing): string[] => body.items.map((row) => (row.bundle === null ? (row.split ?? row.direct)?.lotNo.slice(name.length + 1) ?? '' : 'BUNDLE'));

  const ids = (...names: string[]): number[] => names.map((each) => Number(lots[each]));
  /** 묶어 본 줄 — [대표 LOT, 봉지 번호, 묶인 봉지, 수량 합]. */
  const groups = (body: Listing) => body.items.flatMap((row) => (row.split === null ? [] : [[row.split.lotNo.slice(name.length + 1), row.splitNo, row.siblingLotIds, row.groupQty]]));

  const lot = async (key: string, created: string, over: { parent?: string; source?: [string, bigint] } = {}): Promise<bigint> => {
    const { lotId } = await fx.lot('A', { parentLotId: over.parent === undefined ? undefined : lots[over.parent], source: over.source });
    await prisma.lot.update({ where: { lot_id: lotId }, data: { lot_no: `${name}-${key}`, created_at: new Date(created) } });
    lots[key] = lotId;
    return lotId;
  };
  const stock = (key: string, location: string, qty = 5) => fx.balance(lots[key], 'A', warehouse, at[location], qty);
  const label = (type: string, target: [string, bigint], seq: number, issuedAt: string, failed = false) => prisma.document_issue_log.create({ data: {
    document_type_code: type, target_type_code: target[0], target_id: target[1], issue_seq: seq, issued_at: new Date(issuedAt),
    reissue_reason_code: seq === 1 ? null : 'DAMAGED', issued_worker_id: pop.workerId, print_outcome_code: failed ? 'FAILED' : 'SUCCEEDED',
    print_failure_reason: failed ? '용지 걸림' : null, print_reported_at: new Date(issuedAt), print_reported_worker_id: pop.workerId,
  } });
  const send = async (lotKeys: string[], issuedAt: string, bundled: boolean) => prisma.goods_issue.create({ data: {
    goods_issue_no: `${name}-GI-${fx.next()}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER', source_document_id: 1n,
    source_warehouse_id: warehouse, issued_at: new Date(issuedAt), status_code: 'POSTED', bundled, destination_type_code: 'LOCATION', destination_id: fx.ids.whole3,
    goods_issue_line: { create: lotKeys.map((key, index) => ({
      line_no: index + 1, item_id: fx.ids.itemA, lot_id: lots[key], issue_qty: 5, uom_id: fx.ids.uom, source_location_id: at['01'],
    })) },
  }, include: { goods_issue_line: { orderBy: { line_no: 'asc' } } } });
  /** 원래 LOT 에서 봉지를 떼어 한 출고로 보낸다. */
  const divide = async (parent: string, pieces: string[], when: string): Promise<void> => {
    for (const piece of pieces) await lot(piece, when, { parent });
    const issue = await send(pieces, when, false);
    for (const line of issue.goods_issue_line) {
      await prisma.lot.update({ where: { lot_id: line.lot_id }, data: { source_type_code: 'GOODS_ISSUE_SPLIT', source_id: line.goods_issue_line_id } });
    }
  };
  const register = async (key: string, posted: string): Promise<void> => {
    await lot(key, posted);
    const row = await prisma.stock_direct_registration.create({ data: {
      registration_no: `${name}-R-${key}`, plant_id: fx.ids.plant, lot_type_code: 'MATERIAL', item_id: fx.ids.itemA, qty: 5, uom_id: fx.ids.uom,
      warehouse_id: warehouse, location_id: at['01'], reason_code: 'OPENING_STOCK', status_code: 'POSTED', posted_at: new Date(posted), lot_id: lots[key],
    } });
    await prisma.lot.update({ where: { lot_id: lots[key] }, data: { source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: row.stock_direct_registration_id } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialReturnFixture(app, prisma);
    await fx.setup();
    name = `${MR_PREFIX}-${fx.run}`;
    await prisma.item.update({ where: { item_id: fx.ids.itemA }, data: { erp_spec: SPEC } });
    warehouse = (await prisma.warehouse.create({ data: {
      plant_id: fx.ids.plant, business_unit_id: fx.ids.unit, warehouse_code: `${name}-W`, warehouse_name: 'w', warehouse_type_code: 'MATERIAL', management_level_code: 'WAREHOUSE',
    } })).warehouse_id;
    for (const key of ['01', '02']) {
      at[key] = (await prisma.location.create({ data: { warehouse_id: warehouse, location_code: `${name}-${key}`, location_name: key, alias_name: `선반${key}` } })).location_id;
    }
    pop = await fx.terminal(`${name}-POP`, 'POP', fx.ids.plant, null, warehouse);

    await lot('BOX', '2026-11-01T00:00:00Z');
    await stock('BOX', '01', 3);
    await label('MATERIAL_LOT_LABEL', ['LOT', lots.BOX], 1, '2026-11-01T01:00:00Z');
    await divide('BOX', ['S1', 'S2', 'S10'], '2026-12-02T03:00:00Z');
    for (const key of ['B1', 'B2']) await lot(key, '2026-11-01T00:00:00Z');
    const sent = await send(['B1', 'B2'], '2026-12-04T03:00:00Z', true);
    const [first] = sent.goods_issue_line;
    bundle = { lineId: first.goods_issue_line_id, no: sent.goods_issue_no, qr: `OMF-GIB|${first.goods_issue_line_id}|${sent.goods_issue_no}|1` };
    await register('D1', '2026-12-03T03:00:00Z');
    await stock('D1', '02');
    // 공장 날짜로는 12-06 0시다.
    await register('D2', '2026-12-05T17:00:00Z');
    await stock('D2', '01');
    await register('D3', '2026-11-01T00:00:00Z');
    await stock('D3', '01');
    await label('MATERIAL_LOT_LABEL', ['LOT', lots.D3], 1, '2026-11-01T01:00:00Z');
    await divide('D3', ['D3S'], '2026-12-01T03:00:00Z');
  });

  afterAll(async () => {
    await app.close();
  });

  it('줄마다 품목 규격을 싣는다 — 화면이 품목을 따로 부르지 않는다', async () => {
    const specs = (await list()).items.map((row) => (row.split ?? row.bundle ?? row.direct)?.item.itemSpec);
    expect(specs).toEqual(Array(9).fill(SPEC));
  });

  const NEWEST = ['D2', 'BUNDLE', 'D1', 'S1', 'S2', 'S10', 'BOX', 'D3S', 'D3'];

  it('세 라벨을 시간순으로 섞고, 봉지를 떼어 낸 직접 등록 LOT 은 분할 줄 하나로만 준다', async () => {
    const body = await list();
    expect(keys(body)).toEqual(NEWEST);
    expect(body.items.map((row) => row.kind)).toEqual(['DIRECT', 'BUNDLE', 'DIRECT', ...Array(6).fill('SPLIT')]);
    expect([body.page.total, body.kindCounts, body.otherStateTotal]).toEqual([9, { split: 6, bundle: 1, cart: 0, direct: 2 }, null]);
    expect(keys(await list({ sort: 'OLDEST' }))).toEqual(['D3S', 'D3', 'S1', 'S2', 'S10', 'BOX', 'D1', 'BUNDLE', 'D2']);
  });

  it('쪽을 이으면 전체와 같고 건수는 쪽이 아니라 전체다', async () => {
    const pages = await Promise.all([1, 2, 3].map((page) => list({ page, size: 4 })));
    expect(pages.flatMap(keys)).toEqual(NEWEST);
    expect(pages.map((body) => [body.page.total, body.kindCounts.split])).toEqual(Array(3).fill([9, 6]));
    expect(await list({ page: 9, size: 4 })).toMatchObject({ items: [], page: { total: 9 }, kindCounts: { split: 6, bundle: 1, cart: 0, direct: 2 } });
  });

  it('위치순은 도착 창고나 위치 코드 순서이고 없는 줄은 맨 뒤다', async () => {
    expect(keys(await list({ sort: 'PLACE', kind: 'DIRECT' }))).toEqual(['D2', 'D1']);
    expect(keys(await list({ sort: 'PLACE' })).slice(-2)).toEqual(['BOX', 'D3']);
  });

  it('종류로 좁혀도 종류별 건수는 그대로고, 등록 묶음 번호는 직접 등록에만 걸린다', async () => {
    expect(await list({ kind: 'BUNDLE' })).toMatchObject({ page: { total: 1 }, kindCounts: { split: 6, bundle: 1, cart: 0, direct: 2 } });
    expect(await list({ batchNo: `${name}-R-D1` })).toMatchObject({ page: { total: 8 }, kindCounts: { split: 6, bundle: 1, cart: 0, direct: 1 } });
  });

  it('기간은 공장 현지 날짜로 양 끝을 넣어 거르고 종류별 건수에도 걸린다', async () => {
    expect(keys(await list({ dateFrom: '2026-12-04', dateTo: '2026-12-05' }))).toEqual(['BUNDLE']);
    expect(keys(await list({ dateFrom: '2026-12-06' }))).toEqual(['D2']);
    expect((await list({ dateTo: '2026-12-02' })).kindCounts).toEqual({ split: 6, bundle: 0, cart: 0, direct: 0 });
  });

  it('글자를 종류마다의 칸에서 찾는다', async () => {
    const found = async (q: string): Promise<string[]> => keys(await list({ q }));
    expect(await found(`${name}-s1`)).toEqual(['S1', 'S10']);
    expect(await found(`${name}-BOX`)).toEqual(['S1', 'S2', 'S10', 'BOX']);
    expect(await found(` ${bundle.no} `)).toEqual(['BUNDLE']);
    expect(await found(`${name}-B2`)).toEqual(['BUNDLE']);
    expect(await found('선반02')).toEqual(['D1']);
    expect(await found(`${name}-R-D2`)).toEqual(['D2']);
    expect(await found('_%_')).toEqual([]);
  });

  it('스캔한 코드는 정확히 같은 라벨을 발행 여부와 상관없이 찾는다 — 묶인 LOT 은 그 묶음이다', async () => {
    const scanned = async (code: string, query: object = {}): Promise<string[]> => keys(await list({ code, ...query }));
    expect(await scanned(`${name}-S1`)).toEqual(['S1']);
    expect(await scanned(`${name}-D3`, { labelState: 'PRINTED', dateFrom: '2026-01-01', dateTo: '2026-01-01', kind: 'BUNDLE' })).toEqual(['D3']);
    expect(await scanned(`${name}-D1`, { batchNo: '다른 묶음' })).toEqual(['D1']);
    expect(await scanned(bundle.qr)).toEqual(['BUNDLE']);
    expect(await scanned(`${name}-B1`)).toEqual(['BUNDLE']);
    expect(await scanned(bundle.qr.replace(/1$/u, '2'))).toEqual([]);
    expect(await scanned(`${name}-S`)).toEqual([]);
  });

  it('묶어 보면 함께 나눈 봉지가 한 줄이고 남은 원래 LOT 은 따로다 — 건수와 쪽은 묶은 줄로, 종류별 건수는 라벨 수로 센다', async () => {
    const flat = await list();
    const qty = (...names: string[]): number => flat.items.reduce((sum, row) => sum + (ids(...names).includes(row.split?.lotId ?? 0) ? row.split?.qty ?? 0 : 0), 0);
    const body = await list({ groupSplits: true });
    expect(keys(body)).toEqual(['D2', 'BUNDLE', 'D1', 'S1', 'BOX', 'D3S', 'D3']);
    expect(groups(body)).toEqual([
      ['S1', null, ids('S1', 'S2', 'S10'), qty('S1', 'S2', 'S10')], ['BOX', 4, ids('BOX'), qty('BOX')], ['D3S', 1, ids('D3S'), qty('D3S')], ['D3', 2, ids('D3'), qty('D3')],
    ]);
    expect([body.page.total, body.kindCounts]).toEqual([7, { split: 6, bundle: 1, cart: 0, direct: 2 }]);
    expect(keys(await list({ groupSplits: true, page: 2, size: 4 }))).toEqual(['BOX', 'D3S', 'D3']);
  });

  it('검색에 맞는 봉지만 묶고, 스캔한 코드나 LOT 을 정해 찾으면 묶지 않는다', async () => {
    expect(groups(await list({ groupSplits: true, q: `${name}-S1` })).map((row) => row.slice(0, 3))).toEqual([['S1', null, ids('S1', 'S10')]]);
    expect(groups(await list({ groupSplits: true, code: `${name}-S2` }))).toEqual([['S2', 2, ids('S1', 'S2', 'S10'), null]]);
    expect(keys(await list({ groupSplits: true, lotIds: ids('S1', 'S2').join(',') }))).toEqual(['S1', 'S2']);
  });

  it('찍은 라벨은 찍은 날로 거르고, 봉지 번호는 바뀌지 않으며 함께 고를 봉지는 상태가 같은 것만이다', async () => {
    const numbers = (body: Listing) => Object.fromEntries(body.items.flatMap((row) => (row.split === null ? [] : [[row.split.lotNo.slice(name.length + 1), [row.splitNo, row.siblingLotIds]]])));
    expect(numbers(await list({ q: `${name}-BOX` }))).toEqual({
      S1: [1, ids('S1', 'S2', 'S10')], S2: [2, ids('S1', 'S2', 'S10')], S10: [3, ids('S1', 'S2', 'S10')], BOX: [4, ids('BOX')],
    });

    await label('MATERIAL_LOT_LABEL', ['LOT', lots.S1], 1, '2026-12-19T17:00:00Z');
    await label('MATERIAL_LOT_LABEL', ['LOT', lots.D1], 1, '2026-12-20T03:00:00Z');
    await label('MATERIAL_LOT_LABEL', ['LOT', lots.D2], 1, '2026-12-20T03:00:00Z', true);
    await label('GOODS_ISSUE_QR', ['GOODS_ISSUE_LINE', bundle.lineId], 1, '2026-12-21T03:00:00Z');

    // 출고는 12-02 지만 찍은 날(공장 12-20)에 나온다.
    const printed = await list({ labelState: 'PRINTED', dateFrom: '2026-12-20', dateTo: '2026-12-20' });
    expect(keys(printed)).toEqual(['D1', 'S1']);
    expect(printed.items.map((row) => row.labelState)).toEqual(['PRINTED', 'PRINTED']);
    expect(numbers(printed)).toEqual({ S1: [1, ids('S1')] });
    expect(keys(await list({ labelState: 'PRINTED', dateFrom: '2026-12-02', dateTo: '2026-12-02' }))).toEqual([]);
    expect(keys(await list({ labelState: 'PRINTED', dateTo: '2026-12-26' }))).toEqual(['BUNDLE', 'D1', 'S1']);
    expect(keys(await list({ labelState: 'PRINTED', dateTo: '2026-12-27' }))).toEqual(['BUNDLE']);

    // 쪽 하나만 받아도 번호는 그대로다.
    expect(numbers(await list({ q: `${name}-S2`, size: 1 }))).toEqual({ S2: [2, ids('S2', 'S10')] });
    expect(keys(await list())).toEqual(['D2', 'S2', 'S10', 'BOX', 'D3S', 'D3']);
    expect(keys(await list({ lotIds: ids('S1', 'S10', 'D1').join(',') }))).toEqual(['S1', 'S10']);
  });

  it('검색어가 있으면 반대쪽 건수를 준다 — 반대쪽 기간은 따로 받는다', async () => {
    const other = async (query: object): Promise<number | null> => (await list({ q: name, ...query })).otherStateTotal;
    expect(await other({ otherDateFrom: '2026-12-20', otherDateTo: '2026-12-21' })).toBe(3);
    expect(await other({ otherDateFrom: '2026-12-20', otherDateTo: '2026-12-20', kind: 'DIRECT' })).toBe(1);
    expect(await other({ labelState: 'PRINTED', dateFrom: '2026-12-20' })).toBe(6);
    // 찍은 S1 은 빠지고 남은 S2 · S10 이 한 줄이다.
    expect(await other({ labelState: 'PRINTED', dateFrom: '2026-12-20', groupSplits: true })).toBe(5);
    expect(groups(await list({ groupSplits: true, q: `${name}-S` })).map((row) => row.slice(0, 3))).toEqual([['S2', null, ids('S2', 'S10')]]);
  });

  it('창고 없는 단말은 라벨 공정이 있을 때 직접 등록만 본다', async () => {
    const line = await fx.terminal(`${name}-LINE`, 'POP', fx.ids.plant, null);
    const seen = async (): Promise<Listing> => (await get({ q: name, warehouseId: Number(warehouse) }, line).expect(200)).body as Listing;
    expect(await seen()).toMatchObject({ items: [], page: { total: 0 }, kindCounts: { split: 0, bundle: 0, cart: 0, direct: 0 } });
    await prisma.terminal_process.create({ data: { terminal_id: line.terminalId, process_id: fx.ids.process, can_print_label: true } });
    // 분할 줄을 못 보는 단말에는 봉지를 떼어 낸 직접 등록 LOT 도 직접 등록 줄로 남는다.
    const body = await seen();
    expect(body.kindCounts).toEqual({ split: 0, bundle: 0, cart: 0, direct: 1 });
    expect(keys((await get({ code: `${name}-D3` }, line).expect(200)).body as Listing)).toEqual(['D3']);
  });

  it('POP 단말만 자기 창고를 읽는다', async () => {
    await get({ warehouseId: Number(warehouse) }).expect(200);
    await get({ warehouseId: Number(fx.ids.material) }).expect(401);
    await get({}, fx.pda).expect(401);
    expect((await get({ q: name }, fx.foreignPop).expect(200)).body.page.total).toBe(0);
    await fx.as(fx.http().get('/api/logistics/print-labels'), 'session').set('Idempotency-Key', randomUUID()).expect(403);
  });

  it('시각이 같은 줄은 LOT 번호를 숫자 크기로 본 순서다', async () => {
    for (const key of ['E10', 'E9']) {
      await register(key, '2026-12-07T03:00:00Z');
      await stock(key, '01');
    }
    expect(keys(await list({ q: `${name}-E` }))).toEqual(['E9', 'E10']);
  });

  it('묶은 줄은 최신순이면 가장 늦은 봉지, 오래된 순이면 가장 이른 봉지의 시각에 놓이고 기간에 맞는 봉지만 든다', async () => {
    await lot('K', '2026-11-01T00:00:00Z');
    await divide('K', ['K1', 'K2'], '2026-12-08T03:00:00Z');
    await prisma.lot.update({ where: { lot_id: lots.K2 }, data: { created_at: new Date('2026-12-10T03:00:00Z') } });
    await register('KD', '2026-12-09T03:00:00Z');
    await stock('KD', '01');
    const seen = async (query: object): Promise<string[]> => keys(await list({ q: `${name}-K`, groupSplits: true, ...query }));
    expect(await seen({ sort: 'NEWEST' })).toEqual(['K1', 'KD']);
    expect(await seen({ sort: 'OLDEST' })).toEqual(['K1', 'KD']);
    expect(await seen({ dateFrom: '2026-12-10' })).toEqual(['K2']);
  });
});
