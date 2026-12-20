/**
 * 창고에서 W/O 로 출고받은 반제품(생산 LOT)의 남은 양 — 자재 LOT 처럼 현장 반납·폐기·넘김을 받는다(omf-all-around#513).
 * 생산창고 출고가 LOT 통째라 소요보다 많이 나가도, 남은 양을 반납하면 대조가 맞아 최종 마감이 된다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다. A 품목에 생산 LOT 을 세워 반제품으로 쓴다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('창고 출고 반제품 LOT 반납·넘김 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'SEMI513');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 그 W/O 로 창고에서 출고한 생산 LOT(반제품). */
  async function issuedSemiLot(workOrderId: bigint, qty: number) {
    const lot = await fx.materialLot('A', Math.max(qty, 1000));
    await prisma.lot.update({ where: { lot_id: lot.lotId }, data: { lot_type_code: 'PRODUCTION' } });
    await fx.issue(lot.lotId, qty, workOrderId, AT(0, 10));
    return lot;
  }
  /** X W/O — 반제품 LOT 을 `issued` 만큼 출고받아 200 을 투입하고 실적 P1·P2 각 100 · 마감. */
  async function overIssued(issued: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await issuedSemiLot(workOrderId, issued);
    await fx.consume(workOrderId, lot, 200, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, slots, lot };
  }
  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const material = async (workOrderId: bigint) => {
    const response = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(response.body)).toBe(true);
    return response.body as { blockers: string[]; materials: Record<string, unknown>[] };
  };
  const lotRow = async (workOrderId: bigint, lot: { lotId: bigint }) => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return (response.body.items as Record<string, unknown>[]).find((row) => row.lotId === Number(lot.lotId));
  };

  it('출고 300 · 투입 200 — 남은 100 을 현장 반납하면 대조가 맞고 최종 마감 계보에 그 반제품 LOT 이 선다', async () => {
    const { workOrderId, slots, lot } = await overIssued(300);
    expect((await material(workOrderId)).materials[0]).toMatchObject({ actualQty: 300, diffQty: 100, judgement: 'SURPLUS' });

    await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 100 }).expect(201);

    expect(await lotRow(workOrderId, lot)).toMatchObject({ lotTypeCode: 'PRODUCTION', issuedQty: 300, fieldReturnQty: 100, remainingQty: 200 });
    expect(await material(workOrderId)).toMatchObject({ blockers: ['RETURN_NOT_RECEIVED'], materials: [{ actualQty: 200, diffQty: 0, judgement: 'MATCH' }] });
    await fx.returnLot(lot.lotId, 100).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect(await fx.matches(workOrderId)).toEqual([
      [slots[0].lot_id, lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
      [slots[1].lot_id, lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER'],
    ]);
  });

  it('남은 100 을 같은 라인의 다음 W/O 로 넘기면 대조가 맞고, 받은 W/O 는 그 반제품 LOT 을 투입한다 · 가진 양보다 많이 넘기면 409', async () => {
    const a = await overIssued(300);
    const { workOrderId: next } = await fx.released('x_10', 100, 2);

    const over = await adjust(a.workOrderId, { kind: 'TRANSFER', lotId: Number(a.lot.lotId), qty: 301, toWorkOrderId: Number(next) }).expect(409);
    expect([over.body.code, over.body.meta]).toEqual(['QTY_EXCEEDED', { availableQty: 300 }]);
    await adjust(a.workOrderId, { kind: 'TRANSFER', lotId: Number(a.lot.lotId), qty: 100, toWorkOrderId: Number(next) }).expect(201);

    expect(await material(a.workOrderId)).toMatchObject({ blockers: [], materials: [{ transferredOutQty: 100, actualQty: 200, diffQty: 0, judgement: 'MATCH' }] });
    expect(await lotRow(next, a.lot)).toMatchObject({ lotTypeCode: 'PRODUCTION', issuedQty: 0, transferredInQty: 100, remainingQty: 100 });
    await fx.consume(next, a.lot, 100, AT(4)).expect(201);
  });

  it('사용 후 폐기도 받는다 — 상한은 가진 양 − 반납 − 폐기다', async () => {
    const { workOrderId, lot } = await overIssued(250);
    const over = await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 251, reason: '오염' }).expect(409);
    expect(over.body.meta).toEqual({ availableQty: 250 });
    await adjust(workOrderId, { kind: 'SCRAP', lotId: Number(lot.lotId), qty: 50, reason: '오염' }).expect(201);
    expect(await material(workOrderId)).toMatchObject({ materials: [{ diffQty: 0, judgement: 'MATCH' }] });
  });
});
