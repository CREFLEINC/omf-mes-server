/** 불량을 빼거나 채운 OQC 합격의 취소(POP P-04-11 · 사용자 결정 2026-12-25) — 재고 · 불량 LOT · 라벨 · 막는 경우. */
import { randomUUID } from 'node:crypto';

import { acceptLotOqc } from './support/accepted-lot-oqc';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

type Lot = { lotId: number; lotNo: string };

describe('불량을 빼고 채운 OQC 합격의 취소 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const cancelled = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel');

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LCR-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LCR-${suffix}`, defect_name: `채우기 취소 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);
  afterAll(() => x.close());

  async function donor(): Promise<Lot> {
    const lot = await x.makeLot();
    await acceptLotOqc(x.prisma, lot.lotId);
    return lot;
  }
  const remove = async (lot: Lot, removedQty: number, refills: [Lot, number][], extra: object = {}) => (await x.judge(lot.lotId, 'ACCEPTED', {
    removedQty, businessDate: '2026-12-24', defects: [{ defectCodeId, defectQty: removedQty }],
    refills: refills.map(([from, qty]) => ({ sourceLotId: from.lotId, qty })), ...extra,
  })) as unknown as { inspectionResultId: number; defectLot: Lot & { nonconformanceNo: string } };
  const cancel = (resultId: number) =>
    x.f.asTerminal(x.f.http().post(`/api/quality/lot-oqc-inspections/${resultId}:cancel`).set('Idempotency-Key', randomUUID()), x.f.pop);
  const qtyOf = async (...lots: Lot[]) => Promise.all(lots.map(async ({ lotId }) =>
    Number((await x.prisma.inventory_balance.aggregate({ where: { lot_id: BigInt(lotId) }, _sum: { on_hand_qty: true } }))._sum.on_hand_qty)));
  const lotRow = ({ lotId }: Lot) => x.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } });
  const labels = (body: { labels: { lotId: number; qty: number }[] }) => body.labels.map((label) => [label.lotId, label.qty]);

  it('취소하면 재고는 빼기 전으로, 불량 LOT 은 폐번으로, 부적합은 취소로 돌아가고 수량이 바뀐 LOT 의 라벨을 다시 뽑는다', async () => {
    const [lot, one, two] = [await x.makeLot(), await donor(), await donor()];
    const made = await remove(lot, 5, [[one, 1], [two, 2]]);
    expect(await qtyOf(lot, made.defectLot, one, two)).toEqual([23, 5, 24, 23]);

    const { body } = await cancel(made.inspectionResultId).expect(200);

    expect(cancelled(body)).toBe(true);
    expect(body).toMatchObject({
      lotStatusCode: 'NORMAL', cancelledNonconformanceNo: made.defectLot.nonconformanceNo,
      voidedLot: { lotId: made.defectLot.lotId, lotNo: made.defectLot.lotNo },
    });
    expect(await qtyOf(lot, made.defectLot, one, two)).toEqual([25, 0, 25, 25]);
    expect((await lotRow(made.defectLot)).lifecycle_status_code).toBe('VOIDED');
    expect(labels(body)).toEqual([[one.lotId, 25], [two.lotId, 25], [lot.lotId, 25]]);
    expect(await x.prisma.defect_record.count({ where: { inspection_result_id: BigInt(made.inspectionResultId) } })).toBe(0);
    const ledger = await x.prisma.inventory_transaction.findMany({ where: { source_document_type_code: 'INSPECTION_RESULT', source_document_id: BigInt(made.inspectionResultId) } });
    expect(ledger.map((row) => row.business_date.toISOString().slice(0, 10))).toEqual(['2026-12-24', '2026-12-24']);
    await x.f.asTerminal(x.f.http().post('/api/app/document-issues').set('Idempotency-Key', randomUUID()), x.f.pop)
      .send({ documentTypeCode: 'PRODUCTION_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: made.defectLot.lotId }], reissueReasonCode: 'DAMAGED' }).expect(422);

    const again = await remove(lot, 5, [[one, 5]]);
    expect(await qtyOf(lot, one)).toEqual([25, 20]);
    expect(labels((await cancel(again.inspectionResultId).expect(200)).body)).toEqual([[one.lotId, 25]]);
  });

  it('제품을 준 LOT 의 판정은 받은 LOT 의 판정을 취소한 다음에 취소한다 — 받은 LOT 을 알려 준다', async () => {
    const [giver, lot] = [await x.makeLot(), await x.makeLot()];
    const first = await x.judge(giver.lotId, 'ACCEPTED');
    const second = await remove(lot, 2, [[giver, 2]]);
    expect((await x.look(giver.lotNo)).lastJudgment.cancelBlockedCode).toBe('REFILL_GIVEN');
    expect((await cancel(first.inspectionResultId).expect(409)).body).toMatchObject({ code: 'REFILL_GIVEN', conflictingLotId: lot.lotId });

    await cancel(second.inspectionResultId).expect(200);
    await cancel(first.inspectionResultId).expect(200);
  });

  it('같은 LOT 이 여러 판정에 제품을 줬어도 먼저 한 판정을 취소한다 · 보류 뒤의 합격을 취소하면 보류도 취소한다', async () => {
    const [giver, a, b] = [await donor(), await x.makeLot(), await x.makeLot()];
    const held = await x.judge(a.lotId, 'HELD');
    const first = await remove(a, 2, [[giver, 2]]);
    await remove(b, 3, [[giver, 3]]);
    await cancel(first.inspectionResultId).expect(200);
    expect(await qtyOf(giver)).toEqual([22]);
    expect((await cancel(held.inspectionResultId).expect(200)).body).toMatchObject({ lotStatusCode: 'NORMAL', voidedLot: null, labels: [] });
  });

  it('재작업 뒤 다시 합격하면서 덜 채운 판정도 취소한다 — LOT 은 불량으로 돌아가고 라벨은 원래 수량이다', async () => {
    const lot = await x.makeLot();
    await x.judge(lot.lotId, 'REJECTED');
    await x.prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: x.f.ids.rework, location_id: x.f.ids.locRework } });
    const made = await remove(lot, 2, []);
    const { body } = await cancel(made.inspectionResultId).expect(200);
    expect([body.lotStatusCode, labels(body)]).toEqual(['DEFECTIVE', [[lot.lotId, 25]]]);
  });

  type Made = { lot: Lot; giver: Lot; defect: Lot & { nonconformanceNo: string } };
  const touch = (lot: Lot, data: object) => x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data });
  const pick = async (lot: Lot) => {
    const order = await x.f.request([{ allocated: 23 }]);
    await x.prisma.shipment_request_lot.create({ data: {
      shipment_request_line_id: BigInt(order.lineIds[0]), lot_id: BigInt(lot.lotId), picked_qty: 23, uom_id: x.f.ids.uom, status_code: 'PICKED',
    } });
  };
  it.each<[string, string, (made: Made) => Promise<unknown>]>([
    ['STOCK_MOVED', '판정한 LOT 을 옮김', ({ lot }) => x.move(lot.lotId, 'wh1', 'wh2')],
    ['STOCK_MOVED', '제품을 준 LOT 을 옮김', ({ giver }) => x.move(giver.lotId, 'wh1', 'wh2', 23)],
    ['STOCK_MOVED', '불량 LOT 을 불량 창고로 옮김', ({ defect }) => x.move(defect.lotId, 'wh1', 'defect', 2)],
    ['LOT_ALREADY_PICKED', '제품을 준 LOT 이 출하로 피킹됨', ({ giver }) => pick(giver)],
    ['DISPOSITION_STARTED', '불량 LOT 의 처분을 시작함', ({ defect }) => x.prisma.nonconformance.updateMany({ where: { nonconformance_no: defect.nonconformanceNo }, data: { status_code: 'DECIDED' } })],
    ['LOT_STATUS_CHANGED', '제품을 준 LOT 이 보류됨', ({ giver }) => touch(giver, { status_code: 'SUSPECT' })],
    ['LOT_STATUS_CHANGED', '불량 LOT 의 상태가 바뀜', ({ defect }) => touch(defect, { status_code: 'NORMAL' })],
  ])('409 %s — %s, 재고도 그대로다', async (code, _case, change) => {
    const [lot, giver] = [await x.makeLot(), await donor()];
    const made = await remove(lot, 2, [[giver, 2]]);
    await change({ lot, giver, defect: made.defectLot });
    expect((await cancel(made.inspectionResultId).expect(409)).body.code).toBe(code);
    expect(await qtyOf(lot, giver, made.defectLot)).toEqual([25, 23, 2]);
  });

  it('제품을 준 LOT 의 상태를 바꾸는 중이면 끝나기를 기다려 바뀐 상태로 판단한다', async () => {
    const [lot, giver] = [await x.makeLot(), await donor()];
    const made = await remove(lot, 2, [[giver, 2]]);
    const { pending } = await x.prisma.$transaction(async (tx) => {
      await tx.lot.update({ where: { lot_id: BigInt(giver.lotId) }, data: { status_code: 'SUSPECT' } });
      const response = cancel(made.inspectionResultId).then((answer) => answer);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { pending: response };
    });
    expect((await pending).body.code).toBe('LOT_STATUS_CHANGED');
  });
});
