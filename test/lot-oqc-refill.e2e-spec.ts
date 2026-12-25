/** 불량을 뺀 자리를 다른 합격 LOT 의 제품으로 채우기(POP P-04-11 · 사용자 결정 2026-12-25) — 재고 · 기록 · 거절 · 동시 판정. */
import { randomUUID } from 'node:crypto';

import { acceptLotOqc } from './support/accepted-lot-oqc';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { BalanceSpec, SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

type Refill = { sourceLotId: number; sourceLocationId?: number; qty: number };

describe('생산 창고 OQC 채우기 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const validate = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LRF-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LRF-${suffix}`, defect_name: `채우기 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);
  afterAll(() => x.close());

  async function make(accepted: boolean, balances: BalanceSpec[] = [{ warehouse: 'wh1', qty: 25 }]) {
    const lot = await x.f.lot({ balances, workOrder: await x.f.workOrder() });
    await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', lifecycle_status_code: 'ACTIVE' } });
    if (accepted) await acceptLotOqc(x.prisma, lot.lotId);
    return lot;
  }
  const judge = (lotId: number, removedQty: number, refills: Refill[]) =>
    x.f.asTerminal(x.f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), x.f.pop).send({
      lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-25T03:00:00.000Z', businessDate: '2026-12-24', removedQty, refills,
      defects: [{ defectCodeId, defectQty: 10 }],
    });
  const stock = async (lotId: number) => (await x.prisma.inventory_balance.findMany({
    where: { lot_id: BigInt(lotId) }, orderBy: { inventory_balance_id: 'asc' },
  })).map((row) => [Number(row.location_id), row.on_hand_qty.toNumber()]);
  const resultsOf = (lotId: number) => x.prisma.inspection_result.count({ where: { inspection_request: { lot_id: BigInt(lotId) } } });

  it('불량 5개를 빼고 두 LOT 에서 5개를 가져와 채우면 원래 수량 그대로 합격하고, 준 LOT 은 그만큼 준다', async () => {
    const { loc1a, loc1b } = x.f.ids;
    const [lot, one, two] = [await make(false), await make(true, [{ warehouse: 'wh1', qty: 25 }, { warehouse: 'wh1', location: 'loc1b', qty: 10 }]), await make(true)];
    const { body } = await judge(lot.lotId, 5, [
      { sourceLotId: one.lotId, sourceLocationId: Number(loc1a), qty: 1 }, { sourceLotId: two.lotId, qty: 2 }, { sourceLotId: one.lotId, sourceLocationId: Number(loc1b), qty: 2 },
    ]).expect(201);

    expect(validate(body)).toBe(true);
    expect(body.refills).toEqual([{ sourceLotId: one.lotId, sourceLotNo: one.lotNo, qty: 3 }, { sourceLotId: two.lotId, sourceLotNo: two.lotNo, qty: 2 }]);
    expect(await stock(lot.lotId)).toEqual([[Number(loc1a), 25]]);
    expect(await stock(body.defectLot.lotId)).toEqual([[Number(loc1a), 5]]);
    expect([await stock(one.lotId), await stock(two.lotId)]).toEqual([[[Number(loc1a), 24], [Number(loc1b), 8]], [[Number(loc1a), 23]]]);
    const removal = await x.prisma.lot_oqc_removal.findUniqueOrThrow({
      where: { inspection_result_id: BigInt(body.inspectionResultId) }, include: { lot_oqc_refill: { orderBy: { refill_qty: 'asc' } } },
    });
    expect(removal.lot_oqc_refill.map((row) => [Number(row.source_lot_id), Number(row.source_location_id), Number(row.refill_qty)]).sort()).toEqual([
      [one.lotId, Number(loc1a), 1], [one.lotId, Number(loc1b), 2], [two.lotId, Number(loc1a), 2],
    ].sort());
  });

  it('덜 채우면 그만큼 준 수량으로 합격한다', async () => {
    const [lot, donor] = [await make(false), await make(true)];
    await judge(lot.lotId, 5, [{ sourceLotId: donor.lotId, qty: 2 }]).expect(201);
    expect((await stock(lot.lotId))[0][1]).toBe(22);
  });

  it.each<[string, number, (donor: number) => Refill[], string, string]>([
    ['뺀 수량보다 많음', 2, (donor) => [{ sourceLotId: donor, sourceLocationId: 1, qty: 3 }], 'refills', 'RANGE'],
    ['빼지 않고 채움', 0, (donor) => [{ sourceLotId: donor, qty: 1 }], 'refills', 'RANGE'],
    ['자리가 둘인데 고르지 않음', 2, (donor) => [{ sourceLotId: donor, qty: 1 }], 'refills[0].sourceLocationId', 'REQUIRED'],
    ['없는 자리', 2, (donor) => [{ sourceLotId: donor, sourceLocationId: 1, qty: 1 }], 'refills[0].sourceLocationId', 'INVALID'],
    ['없는 LOT', 2, () => [{ sourceLotId: 999_999_999, qty: 1 }], 'refills[0].sourceLotId', 'INVALID'],
    ['같은 자리 두 번', 2, (donor) => [0, 1].map(() => ({ sourceLotId: donor, sourceLocationId: Number(x.f.ids.loc1a), qty: 1 })), 'refills[1]', 'DUPLICATE'],
  ])('400 — %s, 판정도 남지 않는다', async (_case, removedQty, refills, field, code) => {
    const [lot, donor] = [await make(false), await make(true, [{ warehouse: 'wh1', qty: 5 }, { warehouse: 'wh1', location: 'loc1b', qty: 5 }])];
    const { body } = await judge(lot.lotId, removedQty, refills(donor.lotId)).expect(400);
    expect(body.errors[0]).toMatchObject({ field, code });
    expect([await resultsOf(lot.lotId), (await stock(lot.lotId))[0][1]]).toEqual([0, 25]);
  });

  it('가져올 수 없는 LOT 과 그 자리에 모자란 수량은 어느 LOT 인지와 함께 409 이고, 판정도 남지 않는다', async () => {
    const [lot, waiting, small] = [await make(false), await make(false), await make(true, [{ warehouse: 'wh1', qty: 1 }])];
    const blocked = await judge(lot.lotId, 2, [{ sourceLotId: waiting.lotId, qty: 2 }]).expect(409);
    expect(blocked.body).toMatchObject({ code: 'OQC_NOT_ACCEPTED', conflictingLotId: waiting.lotId });
    const short = await judge(lot.lotId, 2, [{ sourceLotId: small.lotId, qty: 2 }]).expect(409);
    expect(short.body).toMatchObject({ code: 'REFILL_QTY_EXCEEDED', conflictingLotId: small.lotId });
    const vietnamese = await judge(lot.lotId, 2, [{ sourceLotId: small.lotId, qty: 2 }]).set('Accept-Language', 'vi').expect(409);
    expect(vietnamese.body.message).toBe(`Không lấy hàng từ LOT ${small.lotNo} được. Số lượng có thể lấy ở vị trí đó là 1.`);
    expect(await resultsOf(lot.lotId)).toBe(0);
  });

  it('두 판정이 같은 LOT 의 마지막 제품을 동시에 가져오면 하나만 된다', async () => {
    const [first, second, donor] = [await make(false), await make(false), await make(true, [{ warehouse: 'wh1', qty: 2 }])];
    const answers = await Promise.all([first, second].map((lot) => judge(lot.lotId, 2, [{ sourceLotId: donor.lotId, qty: 2 }])));
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect((await stock(donor.lotId))[0][1]).toBe(0);
  });

  it('가져올 LOT 의 상태를 바꾸는 중이면 끝나기를 기다려 바뀐 상태로 판단한다', async () => {
    const [lot, donor] = [await make(false), await make(true)];
    const answer = await x.prisma.$transaction(async (tx) => {
      await tx.lot.update({ where: { lot_id: BigInt(donor.lotId) }, data: { status_code: 'SUSPECT' } });
      const pending = judge(lot.lotId, 2, [{ sourceLotId: donor.lotId, qty: 2 }]).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { pending };
    });
    expect((await answer.pending).body).toMatchObject({ code: 'LOT_NOT_NORMAL', conflictingLotId: donor.lotId });
  });

  it('서로의 LOT 에서 가져오는 두 판정도 교착 없이 끝난다', async () => {
    const [a, b] = [await make(true), await make(true)];
    const answers = await Promise.all([judge(a.lotId, 2, [{ sourceLotId: b.lotId, qty: 2 }]), judge(b.lotId, 2, [{ sourceLotId: a.lotId, qty: 2 }])]);
    expect(answers.map((answer) => answer.status)).toEqual([201, 201]);
    expect([(await stock(a.lotId))[0][1], (await stock(b.lotId))[0][1]]).toEqual([23, 23]);
  });
});
