/**
 * 피처 018 W-03-01 반제품 남은 수량 — LOT 현황 목록 수량 칸(`wipRemainingQty`·LOT 단위)·「남은 수량 있는 것만」(목록·요약 같이),
 * LOT 상세 수량 내역·「수량 이력」(FR-016~019 · R-8 · omf-all-around#365). 반제품이 아닌 줄과 W-01-07 은 그대로다(SC-002·006).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };
type Row = { lotId: number; lotNo: string; lotStatusCode: string; wipRemainingQty?: number; uomId?: number };

describe('W-03-01 반제품 남은 수량 (피처 018 S4, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let s1: Lot;
  let s2: Lot;
  let op20: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    // 목록은 품목으로 거르므로 실행마다 새 마스터를 쓴다 — 앞 실행의 반제품이 섞이지 않게.
    fx = new FinalCloseFixture(app, prisma, `WIPLS${randomUUID().slice(0, 4).toUpperCase()}`, ['W-03-01-WIP-ADJ']);
    await fx.setup();
    // Q1 — ABC 공정 10 실적 100(S1) → 공정 20 에 S1 60 투입·실적 60(S2).
    const a = await fx.released('abc1_10', 100, 1);
    await fx.result(a.workOrderId, a.slots[0].lot_id, 100, AT(1)).expect(201);
    s1 = { lotId: a.slots[0].lot_id, itemId: fx.wip.ids.itemAbc };
    const b = await fx.released('abc1_20', 60, 1);
    op20 = b.workOrderId;
    await input(b.workOrderId, s1, 60).expect(201);
    await fx.result(b.workOrderId, b.slots[0].lot_id, 60, AT(4)).expect(201);
    s2 = { lotId: b.slots[0].lot_id, itemId: fx.wip.ids.itemAbc };
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  function input(workOrderId: bigint, lot: Lot, qty: number, inputPathCode = 'SCAN') {
    return fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: AT(3), inputPathCode });
  }
  const list = (query: Record<string, unknown>, cookie = fx.cookie) =>
    fx.http().get('/api/quality/lot-statuses').query({ itemId: Number(fx.wip.ids.itemAbc), size: 200, ...query }).set('Cookie', cookie);
  const summary = (query: Record<string, unknown>) =>
    fx.http().get('/api/quality/lot-status-summary').query({ itemId: Number(fx.wip.ids.itemAbc), ...query }).set('Cookie', fx.cookie);
  const rowOf = (body: { items: Row[] }, lot: Lot) => body.items.find((row) => row.lotId === Number(lot.lotId));
  const total = (body: { counts: { lotCount: number }[] }) => body.counts.reduce((acc, cell) => acc + cell.lotCount, 0);

  it('Q1·US1-1·FR-016·SC-001 — 반제품·품목 ABC 조회에 S1 40·S2 60 이 수량 칸(wipRemainingQty)에, 단위는 LOT 단위', async () => {
    const response = await list({ lotTypeCode: 'WIP' }).expect(200);

    expect(contractValidator('quality-03품질.json', 'GET /quality/lot-statuses')(response.body)).toBe(true);
    expect(rowOf(response.body, s1)).toMatchObject({ wipRemainingQty: 40, uomId: Number(fx.uom) });
    expect(rowOf(response.body, s2)).toMatchObject({ wipRemainingQty: 60, uomId: Number(fx.uom) });
  });

  it('Q2·FR-017 — wipRemainingOnly=true 는 목록과 요약 카드가 같은 모집단(남은 > 0 반제품)을 센다', async () => {
    const rows = (await list({ lotTypeCode: 'WIP', wipRemainingOnly: true }).expect(200)).body;
    const cards = (await summary({ lotTypeCode: 'WIP', wipRemainingOnly: true }).expect(200)).body;
    expect(rows.items.every((row: Row) => (row.wipRemainingQty ?? 0) > 0)).toBe(true);
    expect(total(cards)).toBe(rows.page.total);
  });

  it('Q4·US1-4·FR-019 — S2 상세: 생산 공정·W/O 번호, 실적·투입 길별(SCAN·LIST·ADMIN_CONFIRM·LEGACY)·옛 자동 연결·조정·남은·생산일, 「수량 이력」', async () => {
    const { workOrderId: op30 } = await fx.released('abc1_30', 100, 1);
    await input(op30, s2, 10).expect(201);
    const legacy = await input(op30, s2, 3).expect(201);
    await prisma.material_consumption.update({ where: { material_consumption_id: BigInt(legacy.body.materialConsumptionId) }, data: { input_path_code: null } });
    await input(op30, s2, 5, 'LIST').expect(201);
    await fx.http().post(`/api/production/work-orders/${op30}/wip-inputs`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ lotId: Number(s2.lotId), qty: 5, reason: '라벨 분실' }).expect(201);
    await fx.http().post(`/api/trace/lots/${s2.lotId}/wip-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ adjustQty: -5, reasonCode: 'SCRAP', memo: '파손' }).expect(201);

    const detail = (await fx.wip.getLot(s2.lotId).expect(200)).body.lot;
    const op20No = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: op20 } })).work_order_no;
    expect(detail).toMatchObject({
      producedOperation: { workOrderId: Number(op20), workOrderNo: op20No, operationSeq: 20 },
      wipProducedQty: 60, wipInputQty: 23, wipInputByPath: { SCAN: 10, LIST: 5, ADMIN_CONFIRM: 5, LEGACY: 3 },
      wipChainedQty: 0, wipAdjustedQty: -5, wipRemainingQty: 32, producedOn: '2026-11-27',
    });
    expect(contractValidator('logistics-01자재창고.json', 'GET /trace/lots/{lotId}')((await fx.wip.getLot(s2.lotId).expect(200)).body)).toBe(true);
    expect(rowOf((await list({ lotTypeCode: 'WIP' }).expect(200)).body, s2)?.wipRemainingQty).toBe(32);

    const history = await fx.http().get(`/api/trace/lots/${s2.lotId}/wip-history`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator('logistics-01자재창고.json', 'GET /trace/lots/{lotId}/wip-history')(history.body)).toBe(true);
    expect(history.body.page.total).toBe(6);
    expect(history.body.items[0]).toMatchObject({ kind: 'ADJUST', qty: -5, reasonCode: 'SCRAP', memo: '파손', workOrderId: null, actorName: expect.any(String) });
    const kinds = history.body.items.map((row: { kind: string; qty: number; inputPathCode: string | null }) => [row.kind, row.qty, row.inputPathCode]);
    expect(kinds).toEqual(expect.arrayContaining([['RESULT', 60, null], ['INPUT', -10, 'SCAN'], ['INPUT', -3, null], ['INPUT', -5, 'LIST'], ['INPUT', -5, 'ADMIN_CONFIRM']]));
    const admin = history.body.items.find((row: { inputPathCode: string | null }) => row.inputPathCode === 'ADMIN_CONFIRM');
    expect(admin).toMatchObject({ memo: '라벨 분실', workOrderId: Number(op30), actorName: expect.any(String) });
    const paged = await fx.http().get(`/api/trace/lots/${s2.lotId}/wip-history`).query({ size: 2 }).set('Cookie', fx.cookie).expect(200);
    expect([paged.body.items.length, paged.body.page.total]).toEqual([2, 6]);
  });

  it('Q4 — 반제품이 아닌 LOT 의 수량 이력은 404, W-03-01 없는 계정은 403', async () => {
    const material = await fx.materialLot('A');
    await fx.http().get(`/api/trace/lots/${material.lotId}/wip-history`).set('Cookie', fx.cookie).expect(404);
    await fx.http().get(`/api/trace/lots/${s1.lotId}/wip-history`).set('Cookie', fx.plainCookie).expect(403);
  });

  it('Q3·US1-2·FR-017 — 남은 0 LOT 은 「남은 수량 있는 것만」이면 빠지고, 끄면 0 으로 보인다', async () => {
    const { workOrderId } = await fx.released('abc2_20', 100, 1);
    await input(workOrderId, s1, 40).expect(201);

    expect(rowOf((await list({ lotTypeCode: 'WIP', wipRemainingOnly: true }).expect(200)).body, s1)).toBeUndefined();
    expect(rowOf((await list({ lotTypeCode: 'WIP', wipRemainingOnly: false }).expect(200)).body, s1)).toMatchObject({ wipRemainingQty: 0 });
    expect(rowOf((await list({ lotTypeCode: 'WIP' }).expect(200)).body, s1)).toMatchObject({ wipRemainingQty: 0 });
  });

  it('Q5·US1-5 — 보류·불량이어도 남은 수량은 그대로 세고 품질 상태 칸은 지금 그대로', async () => {
    const before = rowOf((await list({ lotTypeCode: 'WIP' }).expect(200)).body, s2)?.wipRemainingQty;
    await prisma.lot.update({ where: { lot_id: s2.lotId }, data: { status_code: 'DEFECTIVE' } });
    await prisma.lot_hold.create({ data: {
      lot_id: s2.lotId, reason_code: 'SUSPECT', status_code: 'HELD', target_lot_status_code: 'DEFECTIVE', held_at: new Date(), held_by: fx.wip.ids.userId,
    } });

    const row = rowOf((await list({ lotTypeCode: 'WIP', heldOnly: true }).expect(200)).body, s2);
    expect(row).toMatchObject({ lotStatusCode: 'DEFECTIVE', wipRemainingQty: before });
    expect((await fx.wip.getLot(s2.lotId).expect(200)).body.lot.wipRemainingQty).toBe(before);
  });

  it('Q6·US1-3 — wipRemainingOnly 는 lotTypeCode=WIP 와만: 다른 유형·유형 없음은 목록·요약 400 INVALID', async () => {
    for (const query of [{ lotTypeCode: 'MATERIAL', wipRemainingOnly: true }, { wipRemainingOnly: true }]) {
      const rows = await list(query).expect(400);
      expect(rows.body.errors[0]).toMatchObject({ field: 'wipRemainingOnly', code: 'INVALID', message: '반제품 유형에서만 쓸 수 있습니다' });
      await summary(query).expect(400);
    }
  });

  it('Q29·FR-018·SC-006·SC-002 — 반제품이 아닌 줄은 wipRemainingQty 키가 없고 칸이 그대로, 반제품은 재고 잔액(W-01-07)에 없다', async () => {
    const material = await fx.materialLot('A');
    await fx.stock(material.lotId, 30);
    const rows = (await fx.http().get('/api/quality/lot-statuses').query({ itemId: Number(fx.itemA), size: 200 }).set('Cookie', fx.cookie).expect(200)).body;
    const row = rows.items.find((item: Row) => item.lotId === Number(material.lotId));
    expect(row).toMatchObject({ lotTypeCode: 'MATERIAL', onHandQty: 30, uomId: Number(fx.uom) });
    expect(row).not.toHaveProperty('wipRemainingQty');
    expect(await prisma.inventory_balance.count({ where: { lot: { item_id: fx.wip.ids.itemAbc, lot_type_code: 'WIP' } } })).toBe(0);
    const all = (await fx.http().get('/api/quality/lot-statuses').query({ itemId: Number(fx.wip.ids.itemAbc), size: 200 }).set('Cookie', fx.cookie).expect(200)).body;
    expect(all.items.filter((item: Row & { lotTypeCode: string }) => item.lotTypeCode !== 'WIP').every((item: Row) => !('wipRemainingQty' in item))).toBe(true);
  });
});
