/** 여러 LOT 에서 뺀 불량을 모은 불량 LOT 의 판정 취소(POP P-04-11 · 사용자 결정 2026-12-26) — 그 판정이 뺀 수량만 돌아간다. */
import { InventoryPostingService } from '../src/core/inventory-posting';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { defectPoolFixture } from './support/lot-oqc-defect-pool-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('모은 불량 LOT 의 OQC 판정 취소 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let p: Awaited<ReturnType<typeof defectPoolFixture>>;
  const cancelled = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel');

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    p = await defectPoolFixture(x, x.app.get(InventoryPostingService));
  }, 120_000);
  afterAll(() => x.close());

  it('둘째 판정을 취소하면 그 수량만 돌아가고 부적합은 줄어든 수량으로 남는다', async () => {
    const { first, pool } = await p.open(2);
    const second = await p.add(pool, 4);
    const before = await p.poolState(pool);
    expect(before.qtys).toEqual([6, 6]);
    expect((await x.look(second.lot.lotNo)).lastJudgment).toMatchObject({ cancelBlockedCode: null, defectLot: { lotId: pool.lotId, qty: 4, totalQty: 6 } });

    const { body } = await p.cancel(second).expect(200);

    expect(cancelled(body)).toBe(true);
    expect(body).toMatchObject({
      voidedLot: null, cancelledNonconformanceNo: null, remainingDefectLot: { lotId: pool.lotId, lotNo: pool.lotNo, totalQty: 2 },
    });
    expect(await p.stockOf(first.lot, second.lot, pool)).toEqual([23, 25, 2]);
    const after = await p.poolState(pool);
    expect(after.qtys).toEqual([2, 2]);
    expect(after.lot.lifecycle_status_code).toBe('ACTIVE');
    expect(after.nc).toMatchObject({ status_code: 'PENDING_DECISION', version_no: before.nc.version_no + 1, inspection_result_id: BigInt(first.inspectionResultId) });
    expect([before.nc.description, after.nc.description].map((text) => ['모으기 01', '모으기 02'].map((name) => text.includes(name))))
      .toEqual([[true, true], [true, false]]);
    expect((await x.look(first.lot.lotNo)).lastJudgment.defectLot).toMatchObject({ qty: 2, totalQty: 2 });
  });

  it('부적합을 연 첫 판정을 취소하면 부적합은 남은 판정에 이어지고, 마지막 판정까지 취소하면 불량 LOT 과 부적합이 없어진다', async () => {
    const { first, pool } = await p.open(3);
    const second = await p.add(pool, 5);

    expect((await p.cancel(first).expect(200)).body).toMatchObject({ voidedLot: null, remainingDefectLot: { totalQty: 5 } });
    expect((await p.poolState(pool)).nc).toMatchObject({
      status_code: 'PENDING_DECISION', inspection_result_id: BigInt(second.inspectionResultId), inspection_request_id: BigInt(second.inspectionRequestId),
    });

    const { body } = await p.cancel(second).expect(200);
    expect(body).toMatchObject({
      voidedLot: { lotId: pool.lotId, lotNo: pool.lotNo }, cancelledNonconformanceNo: pool.nonconformanceNo, remainingDefectLot: null,
    });
    expect(await p.stockOf(first.lot, second.lot, pool)).toEqual([25, 25, 0]);
    const { lot, nc } = await p.poolState(pool);
    expect([lot.lifecycle_status_code, nc.status_code]).toEqual(['VOIDED', 'CANCELLED']);
  });

  it('처분을 시작하면 모인 LOT 어느 것의 판정도 취소할 수 없다', async () => {
    const { first, pool } = await p.open(2);
    const second = await p.add(pool, 2);
    await x.prisma.nonconformance.updateMany({ where: { nonconformance_no: pool.nonconformanceNo }, data: { status_code: 'DECIDED' } });
    for (const judged of [first, second]) {
      expect((await x.look(judged.lot.lotNo)).lastJudgment.cancelBlockedCode).toBe('DISPOSITION_STARTED');
      expect((await p.cancel(judged).expect(409)).body.code).toBe('DISPOSITION_STARTED');
    }
    expect(await p.stockOf(first.lot, second.lot, pool)).toEqual([23, 23, 4]);
  });

  it('처분을 저장하는 중에 취소하면 끝나기를 기다렸다가 거절한다 — 서로 기다리다 멈추지 않는다', async () => {
    const { first, pool } = await p.open(2);
    const { nc } = await p.poolState(pool);
    const { pending } = await x.prisma.$transaction(async (tx) => {
      // 처분 저장과 같은 순서 — 부적합을 잠그고 불량 LOT 을 옮긴다.
      await tx.$queryRaw`SELECT 1 FROM quality.nonconformance WHERE nonconformance_id = ${nc.nonconformance_id} FOR UPDATE`;
      const response = p.cancel(first).then((answer) => answer);
      await new Promise((resolve) => setTimeout(resolve, 700));
      await tx.lot.update({ where: { lot_id: BigInt(pool.lotId) }, data: { status_code: 'SCRAPPED' } });
      await tx.nonconformance.update({ where: { nonconformance_id: nc.nonconformance_id }, data: { status_code: 'DECIDED' } });
      return { pending: response };
    });
    const answer = await pending;
    expect([answer.status, answer.body.code]).toEqual([409, 'DISPOSITION_STARTED']);
  });
});
