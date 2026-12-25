/** 불량 LOT 하나에 여러 판정의 불량을 모은 상태 — 생산 창고 OQC(사용자 결정 2026-12-26). */
import { randomUUID } from 'node:crypto';

import { LotOqcCancelFixture } from './lot-oqc-cancel-fixture';
import { SS_PREFIX } from './shipment-simplified-fixture';

export type Lot = { lotId: number; lotNo: string };
export type Judged = { lot: Lot; inspectionResultId: number; inspectionRequestId: number; resultNo: string };
export type Pool = Lot & { nonconformanceNo: string };

export async function defectPoolFixture(x: LotOqcCancelFixture) {
  const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
    where: { defect_code: `${SS_PREFIX}-LPL-${suffix}` }, update: {},
    create: { defect_code: `${SS_PREFIX}-LPL-${suffix}`, defect_name: `모으기 ${suffix}`, parent_defect_code_id: parentId },
  })).defect_code_id;
  const group = await code('G', null);
  const codes = [Number(await code('01', group)), Number(await code('02', group))];
  /** W/O 의 새 LOT 을 합격으로 판정하면서 불량을 뺀다. */
  const remove = async (qty: number, { workOrder, location, codeIndex = 0 }: { workOrder?: bigint; location?: 'loc1a' | 'loc1b'; codeIndex?: number } = {}) => {
    const lot = await x.makeLot({ workOrder, location });
    const body = await x.judge(lot.lotId, 'ACCEPTED', { defects: [{ defectCodeId: codes[codeIndex], defectQty: qty }], removedQty: qty, businessDate: '2026-12-24' });
    return { ...(body as unknown as Omit<Judged, 'lot'> & { defectLot: Pool & { qty: number; totalQty: number; isNew: boolean } }), lot };
  };

  /** 새 W/O 의 첫 LOT 에서 빼서 불량 LOT 을 만든다. */
  const open = async (qty: number) => {
    const workOrder = await x.f.workOrder();
    const made = await remove(qty, { workOrder });
    return { first: made as Judged, pool: made.defectLot as Pool, workOrder };
  };
  /** 같은 W/O 의 다른 LOT 에서 빼서 그 불량 LOT 에 더한다. */
  const add = async (pool: Lot, qty: number): Promise<Judged> => {
    const made = await remove(qty, { workOrder: (await poolState(pool)).nc.work_order_id as bigint, codeIndex: 1 });
    expect(made.defectLot.lotId).toBe(pool.lotId);
    return made;
  };
  const cancel = (judged: Judged) =>
    x.f.asTerminal(x.f.http().post(`/api/quality/lot-oqc-inspections/${judged.inspectionResultId}:cancel`).set('Idempotency-Key', randomUUID()), x.f.pop);
  const stockOf = async (...lots: Lot[]) => Promise.all(lots.map(async ({ lotId }) =>
    Number((await x.prisma.inventory_balance.aggregate({ where: { lot_id: BigInt(lotId) }, _sum: { on_hand_qty: true } }))._sum.on_hand_qty)));
  /** 불량 LOT 과 그 부적합의 지금 모습. */
  const poolState = async ({ lotId }: Lot) => {
    const lot = await x.prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } });
    const [nc] = await x.nonconformancesOf(lotId);
    const affected = await x.prisma.nonconformance_lot.findFirstOrThrow({ where: { nonconformance_id: nc.nonconformance_id } });
    return { lot, nc, qtys: [lot.initial_qty, affected.affected_qty].map(Number) };
  };
  return { remove, open, add, cancel, stockOf, poolState, defectCodeId: codes[0] };
}
