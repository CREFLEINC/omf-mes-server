/** 불량을 뺀 자리를 채울 LOT 찾기(POP P-04-11 · 사용자 결정 2026-12-25) — 순서 · 자리 · 막힌 이유 · ERP 가 같은 창고로 보는 곳. */
import { acceptLotOqc } from './support/accepted-lot-oqc';
import { LotOqcCancelFixture, lotOqcCancelFixture } from './support/lot-oqc-cancel-fixture';
import { BalanceSpec, SS_PREFIX } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

interface Candidate { lotId: number; producedAt: string | null; sameWorkOrder: boolean; workOrderNo: string; availableQty: number; locations: { locationId: number; availableQty: number }[]; blockedCode: string | null }

describe('가져올 LOT 찾기 (e2e)', () => {
  let x: LotOqcCancelFixture;
  let otherWorkOrder: bigint;
  const validate = contractValidator('quality-03품질.json', 'GET /quality/lot-oqc-inspections:refill-candidates');

  beforeAll(async () => {
    x = await lotOqcCancelFixture();
    const { production_plan_id } = await x.prisma.work_order.findUniqueOrThrow({ where: { work_order_id: x.f.ids.workOrder } });
    otherWorkOrder = (await x.prisma.work_order.create({ data: {
      work_order_no: `${SS_PREFIX}-${x.f.run}-WO2`, production_plan_id, routing_operation_id: x.f.ids.routingOperation,
      item_id: x.f.ids.itemA, uom_id: x.f.ids.uom, order_qty: 1000, status_code: 'RELEASED',
    } })).work_order_id;
  }, 120_000);
  afterAll(() => x.close());

  interface Made { balances?: BalanceSpec[]; accepted?: boolean; workOrderId?: bigint; producedAt?: string; item?: 'A' | 'B'; lotType?: string }
  async function make({ balances = [{ warehouse: 'wh1', qty: 25 }], accepted = true, workOrderId = x.f.ids.workOrder, producedAt, item, lotType = 'PRODUCTION' }: Made = {}) {
    const lot = await x.f.lot({ balances, item });
    await x.prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: lotType, source_id: workOrderId } });
    if (accepted) await acceptLotOqc(x.prisma, lot.lotId);
    if (producedAt !== undefined) await produce(lot.lotId, workOrderId, producedAt);
    return lot;
  }
  async function produce(lotId: number, workOrderId: bigint, at: string): Promise<void> {
    const key = `${x.f.run}-RF-${lotId}`;
    await x.prisma.production_result.create({ data: {
      production_result_no: key, work_order_id: workOrderId, result_sequence: lotId, good_qty: 25, uom_id: x.f.ids.uom, result_source_code: 'MANUAL',
      occurred_at: new Date(at), worker_id: x.f.pop.workerId, status_code: 'CONFIRMED', idempotency_key: key,
      production_result_lot_allocation: { create: { lot_id: BigInt(lotId), allocated_qty: 25, uom_id: x.f.ids.uom } },
    } });
  }
  const ask = (lotId: number, query: Record<string, unknown> = {}, session = x.f.pop) =>
    x.f.asTerminal(x.f.http().get('/api/quality/lot-oqc-inspections:refill-candidates').query({ lotId, ...query }), session);
  const find = async (lotId: number, query: Record<string, unknown> = {}): Promise<Candidate[]> => {
    const { body } = await ask(lotId, query).expect(200);
    expect(validate(body)).toBe(true);
    return body.items;
  };

  it('같은 W/O 의 LOT 이 먼저, 그다음 먼저 만든 순으로 — 막힌 LOT 과 자기 자신은 목록에 없다', async () => {
    const target = await make({ accepted: false });
    const lateOther = await make({ workOrderId: otherWorkOrder, producedAt: '2026-12-02T00:00:00.000Z' });
    const earlyOther = await make({ workOrderId: otherWorkOrder, producedAt: '2026-12-01T00:00:00.000Z' });
    const late = await make({ producedAt: '2026-12-04T00:00:00.000Z', balances: [{ warehouse: 'wh1', qty: 25, picked: 5 }, { warehouse: 'wh1', location: 'loc1b', qty: 4 }] });
    const early = await make({ producedAt: '2026-12-03T00:00:00.000Z' });
    const waiting = await make({ accepted: false });

    const items = await find(target.lotId);
    const made = [target, lateOther, earlyOther, late, early, waiting].map((lot) => lot.lotId);
    expect(items.map((row) => row.lotId).filter((id) => made.includes(id))).toEqual([early, late, earlyOther, lateOther].map((lot) => lot.lotId));
    expect(items.find((row) => row.lotId === late.lotId)).toMatchObject({
      producedAt: '2026-12-04T00:00:00.000Z', sameWorkOrder: true, workOrderNo: `${SS_PREFIX}-WO`, availableQty: 24, blockedCode: null,
      locations: [{ locationId: Number(x.f.ids.loc1a), availableQty: 20 }, { locationId: Number(x.f.ids.loc1b), availableQty: 4 }],
    });
    await x.prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(late.lotId) }, data: { picked_qty: 0, on_hand_qty: 0 } });
  });

  it.each<[string, Made, ((lotId: bigint) => Promise<unknown>) | null]>([
    ['NOT_PRODUCTION_LOT', { lotType: 'MATERIAL' }, null],
    ['DIFFERENT_ITEM', { item: 'B' }, null],
    ['OQC_NOT_ACCEPTED', { accepted: false }, null],
    ['LOT_NOT_NORMAL', {}, (lotId) => x.prisma.lot.update({ where: { lot_id: lotId }, data: { status_code: 'SUSPECT' } })],
    ['LOT_ON_HOLD', {}, (lotId) => x.prisma.lot_hold.create({ data: { lot_id: lotId, reason_code: 'QUALITY', status_code: 'HELD', held_by: x.f.ids.userId, held_at: new Date() } })],
    ['LOT_RESERVED', { balances: [{ warehouse: 'wh1', qty: 25, picked: 25 }] }, null],
    ['IN_TRANSIT', { balances: [{ warehouse: 'wh1', qty: 25, inTransit: true }] }, null],
    ['NO_STOCK', { balances: [] }, null],
    ['WAREHOUSE_NOT_ALLOWED', { balances: [{ warehouse: 'wh2', qty: 25 }] }, null],
  ])('스캔한 LOT 이 막히면 이유를 알린다 — %s', async (blockedCode, spec, prepare) => {
    const target = await make({ accepted: false });
    const lot = await make(spec);
    await prepare?.(BigInt(lot.lotId));
    expect(await find(target.lotId, { lotNo: lot.lotNo })).toEqual([expect.objectContaining({ lotId: lot.lotId, blockedCode, availableQty: 0, locations: [] })]);
    expect((await find(target.lotId)).map((row) => row.lotId)).not.toContain(lot.lotId);
  });

  it('판정하는 LOT 을 스캔하면 SAME_LOT, 없는 번호는 404, 다른 공장 단말은 401', async () => {
    const target = await make();
    expect((await find(target.lotId, { lotNo: target.lotNo }))[0].blockedCode).toBe('SAME_LOT');
    await ask(target.lotId, { lotNo: 'NO-SUCH-LOT' }).expect(404);
    await ask(target.lotId, {}, x.f.foreignPda).expect(401);
  });

  it('재공창고의 LOT 은 ERP W/O 의 창고에 있는 LOT 에서 가져온다 — 다른 창고 것은 막는다', async () => {
    const { ids } = x.f;
    const order = await x.prisma.production_order.findUniqueOrThrow({ where: { production_order_no: `${SS_PREFIX}-PO` } });
    /** 새 창고를 만들어 LOT 재고를 그리로 옮긴다. ERP 창고 칸이 7자라 창고코드도 짧다. */
    const stand = async (lotId: number, code: string, type: string) => {
      const { warehouse_id } = await x.prisma.warehouse.create({ data: {
        plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: code, warehouse_name: type, warehouse_type_code: type, management_level_code: 'WAREHOUSE',
      } });
      const { location_id } = await x.prisma.location.findFirstOrThrow({ where: { warehouse_id, system_role_code: 'WAREHOUSE_WHOLE' } });
      await x.prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lotId) }, data: { warehouse_id, location_id } });
    };
    const [target, sameErp, otherErp] = [await make({ accepted: false }), await make(), await make()];
    await stand(target.lotId, `W${x.f.run}`, 'IN_PROCESS');
    await stand(sameErp.lotId, `M${x.f.run}`, 'PRODUCT');
    const codeOf = async (lotNo: string) => (await find(target.lotId, { lotNo }))[0].blockedCode;

    expect([await codeOf(sameErp.lotNo), await codeOf(otherErp.lotNo)]).toEqual(['WAREHOUSE_NOT_ALLOWED', 'WAREHOUSE_NOT_ALLOWED']);
    await x.prisma.production_order.update({ where: { production_order_id: order.production_order_id }, data: { erp_order_no: `E${x.f.run}`, erp_storage_location_code: `M${x.f.run}` } });
    try {
      expect([await codeOf(sameErp.lotNo), await codeOf(otherErp.lotNo)]).toEqual([null, 'WAREHOUSE_NOT_ALLOWED']);
    } finally {
      await x.prisma.production_order.update({ where: { production_order_id: order.production_order_id }, data: { erp_order_no: null, erp_storage_location_code: null } });
    }
  });
});
