/** 생산 창고 OQC 에서 뺀 불량을 W/O 마다 불량 LOT 하나에 모은다(POP P-04-11 · 사용자 결정 2026-12-26). */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { Pool, defectPoolFixture } from './support/lot-oqc-defect-pool-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('뺀 불량을 W/O 마다 모으기 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let p: Awaited<ReturnType<typeof defectPoolFixture>>;
  const judged = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    p = await defectPoolFixture(x);
  }, 120_000);
  afterAll(() => x.close());

  it('같은 W/O 의 LOT 둘에서 빼면 불량 LOT 과 부적합이 하나씩이고 수량이 합쳐진다', async () => {
    const { first, pool, workOrder } = await p.open(2);
    const { work_order_no: workOrderNo } = await x.prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrder } });
    const next = await x.makeLot({ workOrder });
    expect(await x.look(next.lotNo)).toMatchObject({
      workOrderNo, openDefectLots: [{ locationId: Number(x.f.ids.loc1a), lotId: pool.lotId, lotNo: pool.lotNo, totalQty: 2 }],
    });

    const before = await p.poolState(pool);
    const second = await p.remove(4, { workOrder, codeIndex: 1 });
    const { lot, ...body } = second;
    expect(judged(body)).toBe(true);
    expect(body.defectLot).toEqual({ lotId: pool.lotId, lotNo: pool.lotNo, qty: 4, totalQty: 6, isNew: false, nonconformanceNo: pool.nonconformanceNo });
    expect(await p.stockOf(first.lot, lot, pool)).toEqual([23, 21, 6]);
    const { qtys, nc } = await p.poolState(pool);
    expect(qtys).toEqual([6, 6]);
    expect(nc).toMatchObject({ status_code: 'PENDING_DECISION', version_no: before.nc.version_no + 1, inspection_result_id: BigInt(first.inspectionResultId) });
    expect(nc.description).toMatch(/모으기 01.*모으기 02/);
    expect(await x.nonconformancesOf(pool.lotId)).toHaveLength(1);
  });

  it('W/O 나 뺀 자리가 다르면 따로 모으고, W/O 가 없는 LOT 은 늘 새 불량 LOT 이다', async () => {
    const { pool, workOrder } = await p.open(2);
    const other = await p.remove(1, { workOrder, location: 'loc1b' });
    const elsewhere = await p.remove(1);
    expect([other, elsewhere].map((row) => row.defectLot.isNew)).toEqual([true, true]);
    // 두 자리에 하나씩 열려 있다 — 각자 자기 자리에 모인다.
    expect((await p.remove(1, { workOrder, location: 'loc1b' })).defectLot).toMatchObject({ lotId: other.defectLot.lotId, totalQty: 2 });
    expect((await p.remove(1, { workOrder })).defectLot).toMatchObject({ lotId: pool.lotId, totalQty: 3 });

    const direct = await Promise.all([1, 2].map(async () => {
      const lot = await x.makeLot();
      await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { source_type_code: 'STOCK_DIRECT_REGISTRATION', source_id: BigInt(lot.lotId) } });
      expect(await x.look(lot.lotNo)).toMatchObject({ workOrderNo: null, openDefectLots: [] });
      return lot;
    }));
    const defects = [{ defectCodeId: p.defectCodeId, defectQty: 1 }];
    const made: unknown[] = [];
    for (const lot of direct) made.push((await x.judge(lot.lotId, 'ACCEPTED', { defects, removedQty: 1, businessDate: '2026-12-24' }) as unknown as { defectLot: { isNew: boolean } }).defectLot.isNew);
    expect(made).toEqual([true, true]);
  });

  const nonconformanceOf = async (pool: Pool) => (await p.poolState(pool)).nc;
  const conceded = async (pool: Pool, status_code: string) => x.prisma.concession.create({ data: {
    concession_no: `${x.f.run}-${randomUUID().slice(0, 8)}`, nonconformance_id: (await nonconformanceOf(pool)).nonconformance_id, lot_id: BigInt(pool.lotId),
    approved_qty: 2, uom_id: x.f.ids.uom, valid_from: new Date('2026-12-26T00:00:00.000Z'), status_code,
  } });
  it.each<[string, boolean, (pool: Pool) => Promise<unknown>]>([
    ['처분을 판정했으면', true, async (pool) => x.prisma.nonconformance.update({
      where: { nonconformance_id: (await nonconformanceOf(pool)).nonconformance_id }, data: { status_code: 'DECIDED' } })],
    ['특채를 신청했으면', true, (pool) => conceded(pool, 'REQUESTED')],
    ['특채가 반려됐으면', false, (pool) => conceded(pool, 'REJECTED')],
    ['불량 창고로 옮겼으면', true, (pool) => x.move(pool.lotId, 'wh1', 'defect', 2)],
    ['출고 요청을 했으면', true, (pool) => x.prisma.goods_issue.create({ data: {
      goods_issue_no: `${x.f.run}-${randomUUID().slice(0, 8)}`, issue_type_code: 'SCRAP', source_document_type_code: 'NONCONFORMANCE', source_document_id: 1n,
      source_warehouse_id: x.f.ids.wh1, issued_at: new Date(), status_code: 'REGISTERED',
      goods_issue_line: { create: { line_no: 1, item_id: x.f.ids.itemA, lot_id: BigInt(pool.lotId), issue_qty: 2, uom_id: x.f.ids.uom, source_location_id: x.f.ids.loc1a } },
    } })],
  ])('%s 새 불량 LOT 을 만드는지 — %s', async (_case, isNew, change) => {
    const { pool, workOrder } = await p.open(2);
    await change(pool);
    const { openDefectLots } = await x.look((await x.makeLot({ workOrder })).lotNo);
    expect(openDefectLots).toHaveLength(isNew ? 0 : 1);

    const { defectLot } = await p.remove(3, { workOrder });
    expect([defectLot.isNew, defectLot.lotId === pool.lotId, defectLot.totalQty]).toEqual(isNew ? [true, false, 3] : [false, true, 5]);
    // 다음 불량은 지금 연 불량 LOT 에 모인다.
    expect((await p.remove(1, { workOrder })).defectLot).toMatchObject({ lotId: defectLot.lotId, isNew: false });
  });

  it('네 단말이 동시에 빼도 불량 LOT 은 하나다', async () => {
    const workOrder = await x.f.workOrder();
    const made = await Promise.all([1, 2, 3, 4].map((qty) => p.remove(qty, { workOrder })));
    expect(new Set(made.map((row) => row.defectLot.lotId)).size).toBe(1);
    expect(made.filter((row) => row.defectLot.isNew)).toHaveLength(1);
    expect((await p.poolState(made[0].defectLot)).qtys).toEqual([10, 10]);
    expect(await p.stockOf(made[0].defectLot)).toEqual([10]);
  });

  it('처분을 저장하는 중에 빼면 끝나기를 기다렸다가 새 불량 LOT 을 만든다', async () => {
    const { pool, workOrder } = await p.open(2);
    const { nonconformance_id } = await nonconformanceOf(pool);
    const { pending } = await x.prisma.$transaction(async (tx) => {
      await tx.nonconformance.update({ where: { nonconformance_id }, data: { status_code: 'DECIDED' } });
      const response = p.remove(3, { workOrder }).then((answer) => answer);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { pending: response };
    });
    expect((await pending).defectLot).toMatchObject({ isNew: true, totalQty: 3 });
    expect((await p.poolState(pool)).qtys).toEqual([2, 2]);
  });
});
