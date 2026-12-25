/** 생산 창고 OQC 합격 판정에서 불량 빼기(POP P-04-11 · 사용자 결정 2026-12-25) — 새 불량 LOT · 부적합 · 재고 · 거절. */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { BalanceSpec, SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 불량 빼기 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let defectCodeId: number;
  const validate = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LRM-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LRM-${suffix}`, defect_name: `빼기 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
  }, 120_000);
  afterAll(() => x.close());

  async function makeLot(balances: BalanceSpec[] = [{ warehouse: 'wh1', qty: 25 }]) {
    const lot = await x.f.lot({ balances, workOrder: await x.f.workOrder() });
    await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', lifecycle_status_code: 'ACTIVE' } });
    return lot;
  }
  const bodyOf = (lotId: number, extra: Record<string, unknown> = {}) => ({
    lotId, overallJudgmentCode: 'ACCEPTED', inspectedAt: '2026-12-25T03:00:00.000Z', businessDate: '2026-12-24', removedQty: 2,
    defects: [{ defectCodeId, defectQty: 3, defectDescription: '긁힘' }], ...extra,
  });
  const judge = (lotId: number, extra: Record<string, unknown> = {}) =>
    x.f.asTerminal(x.f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), x.f.pop).send(bodyOf(lotId, extra));
  const stock = async (lotId: number) => (await x.prisma.inventory_balance.findMany({
    where: { lot_id: BigInt(lotId) }, orderBy: { inventory_balance_id: 'asc' },
  })).map((row) => [row.location_id, row.on_hand_qty.toNumber()]);

  it('뺀 2개는 같은 자리의 새 불량 LOT 이 되어 처분 대기 부적합이 서고, 원래 LOT 은 23개로 합격한다', async () => {
    const lot = await makeLot();
    const { body } = await judge(lot.lotId).expect(201);

    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({ lotStatusCode: 'NORMAL', nonconformanceNo: null, defectLot: { qty: 2 } });
    const defectLotId = BigInt(body.defectLot.lotId);
    expect(await stock(lot.lotId)).toEqual([[x.f.ids.loc1a, 23]]);
    expect(await stock(body.defectLot.lotId)).toEqual([[x.f.ids.loc1a, 2]]);
    expect(await x.prisma.lot.findUniqueOrThrow({ where: { lot_id: defectLotId } })).toMatchObject({
      status_code: 'DEFECTIVE', parent_lot_id: BigInt(lot.lotId), source_type_code: 'OQC_REMOVAL_SPLIT', source_id: BigInt(body.inspectionResultId),
    });
    const [nc] = await x.nonconformancesOf(body.defectLot.lotId);
    expect(nc).toMatchObject({ nonconformance_no: body.defectLot.nonconformanceNo, status_code: 'PENDING_DECISION', work_order_id: (await x.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) } })).source_id });
    expect(nc.description).toContain('긁힘');
    expect(await x.nonconformancesOf(lot.lotId)).toEqual([]);
    const result = await x.prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(body.inspectionResultId) } });
    expect([result.inspected_qty, result.accepted_qty, result.rejected_qty].map(Number)).toEqual([25, 23, 2]);
    const removal = await x.prisma.lot_oqc_removal.findFirstOrThrow({ where: { lot_id: BigInt(lot.lotId) } });
    expect(removal).toMatchObject({ inspection_result_id: BigInt(body.inspectionResultId), defect_lot_id: defectLotId, location_id: x.f.ids.loc1a });
    const ledger = await x.prisma.inventory_transaction.findFirstOrThrow({ where: { source_document_type_code: 'INSPECTION_RESULT', source_document_id: BigInt(body.inspectionResultId) } });
    expect(ledger.business_date.toISOString().slice(0, 10)).toBe('2026-12-24');
  });

  it('불량 LOT 은 원래 LOT 의 합격을 이어받지 않는다', async () => {
    const lot = await makeLot();
    await judge(lot.lotId, { removedQty: 0 }).expect(201);
    const { body } = await judge(lot.lotId).expect(201);
    expect(await x.look(body.defectLot.lotNo)).toMatchObject({ lastJudgment: null, blockedCode: 'LOT_DEFECTIVE' });
  });

  it.each([
    ['불합격 판정', { overallJudgmentCode: 'REJECTED' }, 'removedQty', 'INVALID'],
    ['불량 내역 없음', { defects: [] }, 'defects', 'REQUIRED'],
    ['영업일 없음', { businessDate: undefined }, 'businessDate', 'REQUIRED'],
    ['불량 내역 합계보다 많음', { removedQty: 4 }, 'removedQty', 'RANGE'],
    ['검사 수량 전부', { removedQty: 25, defects: [{ defectCodeId: 0, defectQty: 25 }] }, 'removedQty', 'RANGE'],
    ['없는 자리', { removalLocationId: 1 }, 'removalLocationId', 'INVALID'],
  ])('400 — %s', async (_case, extra: Record<string, unknown>, field, code) => {
    const lot = await makeLot();
    const defects = (extra.defects as { defectQty: number }[] | undefined)?.map((row) => ({ ...row, defectCodeId }));
    const { body } = await judge(lot.lotId, { ...extra, ...(defects === undefined ? {} : { defects }) }).expect(400);
    expect(body.errors[0]).toMatchObject({ field, code });
    expect(await x.prisma.inspection_result.count({ where: { inspection_request: { lot_id: BigInt(lot.lotId) } } })).toBe(0);
  });

  it('두 자리에 있는 LOT 은 고른 자리에서만, 집어 두지 않은 수량까지만 뺀다', async () => {
    const lot = await makeLot([{ warehouse: 'wh1', qty: 25 }, { warehouse: 'wh1', location: 'loc1b', qty: 10, picked: 9 }]);
    const missing = await judge(lot.lotId).expect(400);
    expect(missing.body.errors[0]).toMatchObject({ field: 'removalLocationId', code: 'REQUIRED' });
    const short = await judge(lot.lotId, { removalLocationId: Number(x.f.ids.loc1b) }).expect(400);
    expect(short.body.errors[0]).toMatchObject({ field: 'removedQty', code: 'RANGE' });
    await judge(lot.lotId, { removalLocationId: Number(x.f.ids.loc1b), removedQty: 1 }).expect(201);
    expect(await stock(lot.lotId)).toEqual([[x.f.ids.loc1a, 25], [x.f.ids.loc1b, 9]]);
    // 일부만 집힌 재고는 품목을 나눠 쓰는 다른 스위트가 비우지 못한다 — 여기서 치운다.
    await x.prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lot.lotId) }, data: { picked_qty: 0, on_hand_qty: 0 } });
  });

  it('입고 전이라 재고가 없는 LOT 과 시리얼 관리 품목은 뺄 수 없고 판정도 남지 않는다', async () => {
    const waiting = await makeLot([]);
    const worker = await x.prisma.worker.findFirstOrThrow({ where: { worker_no: x.f.pop.workerNo } });
    const made = await x.prisma.production_result.create({ data: {
      production_result_no: `${x.f.run}-RM-${waiting.lotId}`, work_order_id: x.f.ids.workOrder, result_sequence: waiting.lotId, good_qty: 30, uom_id: x.f.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: `${x.f.run}-RM-${waiting.lotId}`,
      production_result_lot_allocation: { create: { lot_id: BigInt(waiting.lotId), allocated_qty: 30, uom_id: x.f.ids.uom } },
    } });
    expect(made).toBeDefined();
    expect((await judge(waiting.lotId).expect(409)).body.code).toBe('NOT_IN_STOCK');

    const serial = await makeLot();
    await x.prisma.item.update({ where: { item_id: x.f.ids.itemA }, data: { serial_control_type_code: 'SERIAL' } });
    try {
      expect((await judge(serial.lotId).expect(409)).body.code).toBe('SERIAL_LOT');
    } finally {
      await x.prisma.item.update({ where: { item_id: x.f.ids.itemA }, data: { serial_control_type_code: 'NONE' } });
    }
    expect(await x.prisma.inspection_result.count({ where: { inspection_request: { lot_id: { in: [waiting, serial].map((lot) => BigInt(lot.lotId)) } } } })).toBe(0);
  });

  it('관리웹 계정은 뺄 수 없다', async () => {
    const lot = await makeLot();
    await x.prisma.worker.updateMany({ where: { worker_no: x.f.pop.workerNo }, data: { app_user_id: x.f.ids.userId } });
    await x.f.asSession(x.f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID())).set('X-Worker-No', x.f.pop.workerNo)
      .send(bodyOf(lot.lotId)).expect(403);
  });
});
