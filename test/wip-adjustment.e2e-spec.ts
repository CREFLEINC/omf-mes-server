/**
 * 피처 018 반제품 조정 — `POST /trace/lots/{lotId}/wip-adjustments` 가 반제품 LOT 의 남은 수량을 사유와 함께 줄이고(음수) 되돌린다(양수 ·
 * 누계 ≤ 0). LOT 잠금 안에서 다시 세고, W/O 최종 마감·품질 상태와 무관하며, 원장·ERP 를 건드리지 않는다(FR-010~013 · R-7 · omf-all-around#365).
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
type Lot = { lotId: bigint; itemId: bigint; workOrderId: bigint };

describe('반제품 조정 (피처 018 S4, e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'WIPADJ', ['W-03-01-WIP-ADJ']);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공정 10 반제품(실적 `produced`)에 공정 20 투입 `used` — 남은 = produced − used. */
  async function semi(produced = 100, used = 60): Promise<Lot> {
    const { workOrderId, slots } = await fx.released('abc1_10', produced, 1);
    await fx.result(workOrderId, slots[0].lot_id, produced, AT(1)).expect(201);
    const lot = { lotId: slots[0].lot_id, itemId: fx.wip.ids.itemAbc, workOrderId };
    if (used > 0) await input((await fx.released('abc2_20', 100, 1)).workOrderId, lot, used).expect(201);
    return lot;
  }
  function input(workOrderId: bigint, lot: Lot, qty: number) {
    return fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(lot.itemId), lotId: Number(lot.lotId), inputQty: qty, uomId: Number(fx.uom), occurredAt: AT(3) });
  }
  const adjust = (lotId: bigint, body: Record<string, unknown>, cookie = fx.cookie, key = randomUUID()) =>
    fx.http().post(`/api/trace/lots/${lotId}/wip-adjustments`).set('Cookie', cookie).set('Idempotency-Key', key).send(body);
  const remaining = async (lotId: bigint) => (await fx.wip.getLot(lotId).expect(200)).body.lot.wipRemainingQty as number;

  it('Q17·US3-1·FR-010 — 남은 40 에 폐기 15·실사 차이 5 → 남은 20, 수량 이력에 ADJUST 두 줄(사유·메모·계정·시각)', async () => {
    const s1 = await semi();

    const first = await adjust(s1.lotId, { adjustQty: -15, reasonCode: 'SCRAP', memo: '라인 정리 중 파손' }).expect(201);
    await adjust(s1.lotId, { adjustQty: -5, reasonCode: 'COUNT_DIFF' }).expect(201);

    expect(contractValidator('logistics-01자재창고.json', 'POST /trace/lots/{lotId}/wip-adjustments', 201)(first.body)).toBe(true);
    expect(first.body).toMatchObject({ lotId: Number(s1.lotId), adjustQty: -15, reasonCode: 'SCRAP', memo: '라인 정리 중 파손', remainingQty: 25, adjustedBy: Number(fx.wip.ids.userId) });
    expect(await remaining(s1.lotId)).toBe(20);
    const history = (await fx.http().get(`/api/trace/lots/${s1.lotId}/wip-history`).set('Cookie', fx.cookie).expect(200)).body.items
      .filter((row: { kind: string }) => row.kind === 'ADJUST');
    expect(history).toEqual([
      expect.objectContaining({ qty: -5, reasonCode: 'COUNT_DIFF', memo: null, actorName: expect.any(String), at: expect.any(String) }),
      expect.objectContaining({ qty: -15, reasonCode: 'SCRAP', memo: '라인 정리 중 파손' }),
    ]);
  });

  it('Q18·US3-2·FR-012 — 남은 초과 줄이기 409 WIP_QTY_EXCEEDED · 누계 0 넘게 늘리기 409 WIP_ADJUST_OVER · 그 안의 늘리기는 된다', async () => {
    const s1 = await semi();
    await adjust(s1.lotId, { adjustQty: -20, reasonCode: 'SCRAP' }).expect(201);

    const over = await adjust(s1.lotId, { adjustQty: -21, reasonCode: 'SCRAP' }).expect(409);
    expect(over.body).toMatchObject({ errors: [expect.objectContaining({ code: 'WIP_QTY_EXCEEDED', message: '남은 수량을 넘습니다 (남은 20)' })], meta: { limitQty: 20 } });
    const up = await adjust(s1.lotId, { adjustQty: 21, reasonCode: 'OTHER' }).expect(409);
    expect(up.body.errors[0]).toMatchObject({ code: 'WIP_ADJUST_OVER', message: '늘릴 수 있는 양을 넘습니다 (최대 20)' });
    expect((await adjust(s1.lotId, { adjustQty: 20, reasonCode: 'OTHER', memo: '잘못 줄임' }).expect(201)).body.remainingQty).toBe(40);
  });

  it('Q18·US3-3·FR-011 — W-03-01-WIP-ADJ 없는 계정은 403', async () => {
    const s1 = await semi();
    await adjust(s1.lotId, { adjustQty: -1, reasonCode: 'SCRAP' }, fx.plainCookie).expect(403);
  });

  it('Q19·US3-4·US3-5·FR-013 — 불량 반제품 폐기, 앞·뒤 W/O 최종 마감 뒤 조정 → 된다', async () => {
    const s1 = await semi();
    await prisma.lot.update({ where: { lot_id: s1.lotId }, data: { status_code: 'DEFECTIVE' } });
    await fx.markFinalized(s1.workOrderId);

    expect((await adjust(s1.lotId, { adjustQty: -40, reasonCode: 'SCRAP' }).expect(201)).body.remainingQty).toBe(0);
  });

  it('Q20·US3-6 — 조정은 ERP 아웃박스·재고 원장에 새 줄을 만들지 않는다', async () => {
    const s1 = await semi();
    const counts = () => Promise.all([prisma.integration_message.count(), prisma.inventory_transaction.count()]);
    const before = await counts();

    await adjust(s1.lotId, { adjustQty: -10, reasonCode: 'SCRAP' }).expect(201);

    expect(await counts()).toEqual(before);
  });

  it('Q28·FR-012·SC-004 — 남은 25 에 투입 20 과 조정 −20 을 동시에 → 하나만 되고 남은 0 아래 없음', async () => {
    const s1 = await semi(100, 75);
    const { workOrderId } = await fx.released('abc2_20', 100, 1);

    const responses = await Promise.all([input(workOrderId, s1, 20), adjust(s1.lotId, { adjustQty: -20, reasonCode: 'SCRAP' })]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await remaining(s1.lotId)).toBe(5);
  });

  it('FR-010 — 반제품 아님·없는 사유 코드 400 INVALID · 0 은 400 RANGE · Idempotency-Key 재전송은 한 번만', async () => {
    const material = await fx.materialLot('A');
    expect((await adjust(material.lotId, { adjustQty: -1, reasonCode: 'SCRAP' }).expect(400)).body.errors[0]).toMatchObject({ field: 'lotId', code: 'INVALID' });
    const s1 = await semi();
    expect((await adjust(s1.lotId, { adjustQty: -1, reasonCode: 'NOPE' }).expect(400)).body.errors[0]).toMatchObject({ field: 'reasonCode', code: 'INVALID' });
    expect((await adjust(s1.lotId, { adjustQty: 0, reasonCode: 'SCRAP' }).expect(400)).body.errors[0]).toMatchObject({ field: 'adjustQty', code: 'RANGE' });
    const key = randomUUID();
    const first = await adjust(s1.lotId, { adjustQty: -3, reasonCode: 'SCRAP' }, fx.cookie, key).expect(201);
    const again = await adjust(s1.lotId, { adjustQty: -3, reasonCode: 'SCRAP' }, fx.cookie, key).expect(201);
    expect(again.body.wipLotAdjustmentId).toBe(first.body.wipLotAdjustmentId);
    expect(await prisma.wip_lot_adjustment.count({ where: { lot_id: s1.lotId } })).toBe(1);
  });
});
