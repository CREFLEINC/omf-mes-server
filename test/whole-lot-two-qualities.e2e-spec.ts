/**
 * 통째 지시서 — 한 위치에 같은 LOT 의 정상·검사 대기 잔액 행이 함께 있을 때(#302 · LOT 판정이 바뀌어도 행 품질은 그대로다).
 * 사용자 결정 Q1·Q2: 두 행을 함께 집고 피킹 줄은 하나(합계) · 출고는 행마다 따로, 원래 품질 그대로.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLQ${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 한 위치의 정상·검사 대기 두 행 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  /** 같은 위치에 그 LOT 의 행을 하나 더 둔다 — 품질·재고 상태만 다르다. */
  async function extraRow(lotId: bigint, at: Place, over: { quality?: string; status?: string; qty: number }) {
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, warehouse_id: at.warehouseId, location_id: at.locationId,
        item_id: fx.items.X, lot_id: lotId, quality_status_code: over.quality ?? 'NORMAL', inventory_status_code: over.status ?? 'AVAILABLE',
        ownership_type_code: 'OWNED', on_hand_qty: over.qty, uom_id: fx.ids.uom,
      },
    });
  }

  /** L1 에 LOT A 정상 100 + 검사 대기 50 · 요청 150. */
  async function twoRows() {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    await extraRow(a.lotId, s.l1, { quality: 'INSPECTION_PENDING', qty: 50 });
    const { orderId } = await fx.released(s.lineId, 'X50', 3);
    return { s, a, orderId };
  }
  const rowsOf = async (lotId: bigint) =>
    (await fx.balance(lotId)).map((row) => [row.quality_status_code, row.inventory_status_code, row.on_hand_qty.toNumber(), row.picked_qty.toNumber()]);
  const issueLines = (orderId: number) => prisma.goods_issue_line.findMany({
    where: { goods_issue: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } }, orderBy: { line_no: 'asc' },
  });
  const ledgerOf = async (ids: (bigint | null)[]) =>
    (await prisma.inventory_transaction_line.findMany({ where: { inventory_transaction_line_id: { in: ids.filter((id): id is bigint => id !== null) } }, orderBy: { line_no: 'asc' } }))
      .map((line) => [line.lot_id, line.qty.toNumber(), line.from_quality_status_code]);
  async function finish(orderId: number, confirmUnpicked?: boolean) {
    const preview = (await fx.preview(orderId).expect(200)).body;
    return { preview, res: await fx.complete(orderId, { token: preview.token, ...(confirmUnpicked === undefined ? {} : { confirmUnpicked }) }) };
  }

  it('① :pick-lot 200 — 두 행을 함께 집고 피킹 줄은 (LOT, 위치) 하나(합계 150) · 두 행 picked 가 오른다', async () => {
    const { s, a, orderId } = await twoRows();
    const res = await fx.pickLot(orderId, a.lotNo).expect(200);
    expect(res.body.items[0]).toMatchObject({ pickedQty: 150, remainingQty: 0 });
    expect((await fx.lines(orderId)).map((line) => [line.lot_id, line.location_id, line.planned_qty.toNumber(), line.picked_qty.toNumber()]))
      .toEqual([[a.lotId, s.l1.locationId, 150, 150]]);
    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 100, 100], ['INSPECTION_PENDING', 'AVAILABLE', 50, 50]]);
  });

  it('② 집은 뒤 완료 200 — 출고 줄 2개·원장 줄 2개(행마다 원래 품질) · 두 행 보유 0', async () => {
    const { s, a, orderId } = await twoRows();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const { preview, res } = await finish(orderId);
    expect(preview.lots.map((lot: { lotNo: string; qty: number }) => [lot.lotNo, lot.qty])).toEqual([[a.lotNo, 150]]);
    expect(res.status).toBe(200);

    const [pickingLine] = await fx.lines(orderId);
    const lines = await issueLines(orderId);
    expect(lines.map((line) => [line.lot_id, line.source_location_id, line.issue_qty.toNumber(), line.picking_line_id])).toEqual([
      [a.lotId, s.l1.locationId, 100, pickingLine.picking_line_id], [a.lotId, s.l1.locationId, 50, pickingLine.picking_line_id],
    ]);
    expect(await ledgerOf(lines.map((line) => line.inventory_transaction_line_id))).toEqual([[a.lotId, 100, 'NORMAL'], [a.lotId, 50, 'INSPECTION_PENDING']]);
    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 0, 0], ['INSPECTION_PENDING', 'AVAILABLE', 0, 0]]);
  });

  it('③ 피킹 없는 완료 — 미리보기가 (LOT, 위치)로 합쳐 COMPLETION_CHANGED 없이 200 · 출고 줄 2개', async () => {
    const { s, a, orderId } = await twoRows();
    const { preview, res } = await finish(orderId, true);
    expect(preview.lots.map((lot: { lotNo: string; locationId: number; qty: number }) => [lot.lotNo, lot.locationId, lot.qty]))
      .toEqual([[a.lotNo, Number(s.l1.locationId), 150]]);
    expect(res.status).toBe(200);
    expect((await issueLines(orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[a.lotId, 100], [a.lotId, 50]]);
    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 0, 0], ['INSPECTION_PENDING', 'AVAILABLE', 0, 0]]);
  });

  it('④ 집기 취소 — 두 행 picked 0 · 줄 없음', async () => {
    const { a, orderId } = await twoRows();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const res = await fx.unpickLot(orderId, a.lotId).expect(200);
    expect(res.body.lines).toEqual([]);
    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 100, 0], ['INSPECTION_PENDING', 'AVAILABLE', 50, 0]]);
  });

  it('⑤ 같은 위치에 IN_TRANSIT 행이 있어도 완료 200 — 그 행은 그대로', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100);
    await extraRow(a.lotId, s.l1, { status: 'IN_TRANSIT', qty: 30 });
    const { orderId } = await fx.released(s.lineId, 'X50');
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const { res } = await finish(orderId);
    expect(res.status).toBe(200);
    expect((await issueLines(orderId)).map((line) => [line.lot_id, line.issue_qty.toNumber()])).toEqual([[a.lotId, 100]]);
    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 0, 0], ['NORMAL', 'IN_TRANSIT', 30, 0]]);
  });

  it('⑥ 행마다 집은 합이 피킹 줄 양과 다르면 여전히 400 — 출고 없음', async () => {
    const { a, orderId } = await twoRows();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    // 다른 경로가 검사 대기 행의 집힘을 10 내린 상황 — 줄은 150, 행 합은 140.
    await prisma.$executeRaw(Prisma.sql`UPDATE inventory.inventory_balance SET picked_qty = picked_qty - 10 WHERE lot_id = ${a.lotId} AND quality_status_code = 'INSPECTION_PENDING'`);
    const { res } = await finish(orderId);
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({ code: 'INVALID', message: '재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.' });
    expect(await issueLines(orderId)).toEqual([]);
  });

  it('⑦ 출고를 취소하면 두 행 모두 나갔던 품질 그대로 다시 집힌 채 돌아오고, 바로 다시 완료한다', async () => {
    const { s, a, orderId } = await twoRows();
    await fx.pickLot(orderId, a.lotNo).expect(200);
    const goodsIssueId = (await finish(orderId)).res.body.goodsIssueId as number;
    const own = await fx.terminal('MOBILE', s.wh);

    await fx.as(fx.http().post(`/api/logistics/goods-issues/${goodsIssueId}:cancel`).set('Idempotency-Key', randomUUID()), own)
      .send({ cancelReason: '잘못 보냄' }).expect(200);

    expect(await rowsOf(a.lotId)).toEqual([['NORMAL', 'AVAILABLE', 100, 100], ['INSPECTION_PENDING', 'AVAILABLE', 50, 50]]);
    expect((await finish(orderId)).res.status).toBe(200);
  });
});
