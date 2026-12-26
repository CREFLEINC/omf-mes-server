/** 불량 LOT 은 불량창고·재작업창고로만 옮긴다(사용자 결정 2026-12-26) — 생산 창고 OQC 가 뺀 불량 LOT 으로 본다. */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { Lot, defectPoolFixture } from './support/lot-oqc-defect-pool-fixture';
import { contractValidator } from './support/wip-lot-fixture';

type Place = 'wh1' | 'wh2' | 'defect' | 'rework';

describe('불량 LOT 의 창고 이동 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let p: Awaited<ReturnType<typeof defectPoolFixture>>;
  const refusedShape = contractValidator('logistics-01자재창고.json', 'POST /logistics/stock-transfers', 409);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    p = await defectPoolFixture(x);
  }, 120_000);
  afterAll(() => x.close());

  const send = (path: string, body: object, language = 'ko') =>
    x.f.asTerminal(x.f.http().post(`/api/logistics/stock-transfers${path}`).set('Idempotency-Key', randomUUID()).set('Accept-Language', language), x.f.pda)
      .send({ businessDate: '2026-12-26', occurredAt: '2026-12-25T18:00:00.000Z', ...body });
  const transfer = (from: Place, to: Place, lots: { lot: Lot; qty: number }[], language?: string) => {
    const location = { wh1: x.f.ids.loc1a, wh2: x.f.ids.loc2, defect: x.f.ids.locDefect, rework: x.f.ids.locRework };
    return send('', {
      transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(x.f.ids.unit), toBusinessUnitId: Number(x.f.ids.unit),
      fromWarehouseId: Number(x.f.ids[from]), toWarehouseId: Number(x.f.ids[to]),
      lines: lots.map(({ lot, qty }) => ({
        itemId: Number(x.f.ids.itemA), lotId: lot.lotId, requestedQty: qty, uomId: Number(x.f.ids.uom),
        fromLocationId: Number(location[from]), toLocationId: Number(location[to]),
      })),
    }, language);
  };
  const linesOf = (lot: Lot) => x.prisma.stock_transfer_line.count({ where: { lot_id: BigInt(lot.lotId) } });

  it('다른 제품 창고로 옮기면 409 이고, 함께 실은 정상 LOT 도 옮기지 않는다', async () => {
    const { first, pool } = await p.open(2);

    const { body } = await transfer('wh1', 'wh2', [{ lot: first.lot, qty: 23 }, { lot: pool, qty: 2 }]).expect(409);

    expect(refusedShape(body)).toBe(true);
    expect(body).toMatchObject({ code: 'LOT_DEFECTIVE', message: `불량 LOT 은 불량창고·재작업창고로만 옮길 수 있습니다. (${pool.lotNo})` });
    expect([await linesOf(first.lot), await linesOf(pool)]).toEqual([0, 0]);
    const vi = await transfer('wh1', 'wh2', [{ lot: pool, qty: 2 }], 'vi').expect(409);
    expect(vi.body.message).toBe(`LOT lỗi chỉ chuyển được vào kho hàng lỗi hoặc kho sửa lại. (${pool.lotNo})`);
    await transfer('wh1', 'wh2', [{ lot: first.lot, qty: 23 }]).expect(201);
  });

  it.each(['defect', 'rework'] as const)('%s 창고로는 옮기고, 거기서 제품 창고로 다시 꺼내지는 못한다', async (place) => {
    const { pool } = await p.open(2);
    const { body } = await transfer('wh1', place, [{ lot: pool, qty: 2 }]).expect(201);
    await send(`/${body.stockTransfer.stockTransferId}:arrive`, { lines: [{ stockTransferLineId: body.lines[0].stockTransferLineId, receivedQty: 2 }] }).expect(200);

    expect((await transfer(place, 'wh2', [{ lot: pool, qty: 2 }]).expect(409)).body.code).toBe('LOT_DEFECTIVE');
    await transfer(place, place === 'defect' ? 'rework' : 'defect', [{ lot: pool, qty: 2 }]).expect(201);
  });

  it('「정상」으로 처분하면 제품 창고로 옮긴다', async () => {
    const { pool } = await p.open(2);
    const { nc } = await p.poolState(pool);
    await x.f.asSession(x.f.http().post(`/api/quality/nonconformances/${nc.nonconformance_id}/disposition-decisions`)
      .set('Idempotency-Key', randomUUID()).set('If-Match', String(nc.version_no)))
      .send({ dispositionTypeCode: 'NORMAL', decisionQty: 2, uomId: Number(x.f.ids.uom), reason: '다시 보니 정상' }).expect(201);

    await transfer('wh1', 'wh2', [{ lot: pool, qty: 2 }]).expect(201);
  });
});
