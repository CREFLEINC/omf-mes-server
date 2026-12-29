/**
 * 다 받은 자재를 잃어 생긴 부족(omf-all-around#542) — 출고 요청이 다 나가 닫힌 뒤에도 부족 조회와 최종 마감 미리보기가 모자란 양을 낸다.
 * 품목 X(1공정 · BOM 자재 A 개당 1) · 지시 100 · A-LOT 100 출고.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const AT = '2026-11-30T00:10:00.000Z';

describe('잃은 자재의 부족 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'LMS54', ['W-02-10']);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 지시 100 W/O 에 A 를 `qty` 내준다. 배포가 낸 요청은 닫는다 — 다 나간 뒤의 모습이다. */
  async function issued(qty = 100) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    await prisma.material_issue_request.updateMany({ where: { work_order_id: workOrderId }, data: { closed_at: new Date() } });
    const lot = await fx.issuedLot(workOrderId, qty, AT);
    await prisma.material_issue_request.updateMany({ where: { work_order_id: workOrderId }, data: { status_code: 'ISSUED' } });
    return { workOrderId, lot, slots };
  }
  const post = (path: string) => fx.http().post(`/api/production/${path}`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID());
  const adjust = (workOrderId: bigint, lot: { lotId: bigint }, kind: string, qty: number, extra: Record<string, unknown> = {}) =>
    post(`work-orders/${workOrderId}/close-adjustments`).send({ kind, lotId: Number(lot.lotId), qty, ...(kind === 'SCRAP' ? { reason: '오염' } : {}), ...extra }).expect(201);
  /** [부족 조회의 기출고, 부족 조회의 부족, 미리보기의 잃은 자재 부족(없으면 null)] */
  async function shortage(workOrderId: bigint): Promise<[number, number, number | null]> {
    const list = await fx.http().get(`/api/logistics/material-issue-requests/shortage?workOrderId=${workOrderId}`).set('Cookie', fx.cookie).expect(200);
    const line = (list.body.items as { itemId: number; issuedQty: number; shortageQty: number }[]).find((row) => row.itemId === Number(fx.itemA));
    const preview = await fx.preview(workOrderId).expect(200);
    expect(contractValidator('production-02생산실행.json', 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    const lost = preview.body.lostMaterialShortages as { itemId: number; shortageQty: number }[] | undefined;
    if (lost !== undefined) expect(lost.map((row) => row.itemId)).toEqual([Number(fx.itemA)]);
    return [line?.issuedQty ?? -1, line?.shortageQty ?? -1, lost?.[0].shortageQty ?? null];
  }

  it('⭐ 다 받은 자재를 폐기하면 그만큼 부족이고, 폐기를 취소하면 사라진다 — 기출고는 그대로다', async () => {
    const { workOrderId, lot } = await issued();
    expect(await shortage(workOrderId)).toEqual([100, 0, null]);
    const scrap = await adjust(workOrderId, lot, 'SCRAP', 30);
    expect(await shortage(workOrderId)).toEqual([100, 30, 30]);
    await post(`work-orders/${workOrderId}/close-adjustments/${scrap.body.adjustmentId}:cancel`).send().expect(200);
    expect(await shortage(workOrderId)).toEqual([100, 0, null]);
  });

  it('넉넉히 받았으면 남는 양을 넘겨 잃은 만큼만 부족이다', async () => {
    const { workOrderId, lot } = await issued(120);
    await adjust(workOrderId, lot, 'SCRAP', 15);
    expect(await shortage(workOrderId)).toEqual([120, 0, null]);
    await adjust(workOrderId, lot, 'FIELD_RETURN', 10);
    expect(await shortage(workOrderId)).toEqual([120, 5, 5]);
  });

  it('덜 받기만 한 W/O 는 미리보기에 내지 않고, 덜 받고 잃었으면 잃은 양까지만 낸다', async () => {
    const { workOrderId, lot } = await issued(60);
    expect(await shortage(workOrderId)).toEqual([60, 40, null]);
    await adjust(workOrderId, lot, 'SCRAP', 10);
    expect(await shortage(workOrderId)).toEqual([60, 50, 10]);
  });

  it('⭐ 추가 출고 요청이 열려 있으면 미리보기에서 빠지고, 출고되면 부족도 0 이 된다', async () => {
    const { workOrderId, lot } = await issued();
    await adjust(workOrderId, lot, 'SCRAP', 30);
    const extra = await prisma.material_issue_request.create({ data: {
      issue_request_no: `LMS-${randomUUID().slice(0, 12)}`, work_order_id: workOrderId, status_code: 'REGISTERED', source_warehouse_id: fx.ids.g,
      material_issue_request_line: { create: [{ line_no: 1, item_id: fx.itemA, requested_qty: 20, uom_id: fx.uom }] },
    } });
    expect(await shortage(workOrderId)).toEqual([100, 30, 10]);
    await prisma.material_issue_request.update({ where: { material_issue_request_id: extra.material_issue_request_id }, data: { status_code: 'CANCELLED' } });
    await fx.issuedLot(workOrderId, 30, AT);
    await prisma.material_issue_request.updateMany({ where: { work_order_id: workOrderId, status_code: 'RELEASED' }, data: { status_code: 'ISSUED' } });
    expect(await shortage(workOrderId)).toEqual([130, 0, null]);
  });

  it('이관을 보낸 W/O 는 모자라고 받은 W/O 는 그만큼 채워진다', async () => {
    const from = await issued();
    const to = await issued(70);
    await prisma.work_order.update({ where: { work_order_id: to.workOrderId }, data: { status_code: 'RELEASED' } });
    await adjust(from.workOrderId, from.lot, 'TRANSFER', 30, { toWorkOrderId: Number(to.workOrderId) });
    expect(await shortage(from.workOrderId)).toEqual([100, 30, 30]);
    expect(await shortage(to.workOrderId)).toEqual([70, 0, null]);
  });

  it('지시 수량을 다 만들었거나 마감했으면 미리보기에 내지 않는다', async () => {
    const { workOrderId, lot, slots } = await issued();
    await adjust(workOrderId, lot, 'SCRAP', 30);
    await fx.result(workOrderId, slots[0].lot_id, 100, '2026-11-30T01:00:00.000Z').expect(201);
    expect((await shortage(workOrderId))[2]).toBeNull();
    const closed = await issued();
    await adjust(closed.workOrderId, closed.lot, 'SCRAP', 30);
    expect((await fx.close(closed.workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    expect((await shortage(closed.workOrderId))[2]).toBeNull();
  });
});
