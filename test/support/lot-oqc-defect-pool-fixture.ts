/** 불량 LOT 하나에 여러 판정의 불량을 모은 상태 — 생산 창고 OQC(사용자 결정 2026-12-26). */
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { InventoryPostingService } from '../../src/core/inventory-posting';
import { exchangeLotStockWithin } from '../../src/core/lot';
import { syncDefectPoolWithin } from '../../src/quality/inspection/lot-oqc-defect-pool';
import { LotOqcCancelFixture } from './lot-oqc-cancel-fixture';
import { SS_PREFIX } from './shipment-simplified-fixture';

export type Lot = { lotId: number; lotNo: string };
export type Judged = { lot: Lot; inspectionResultId: number; inspectionRequestId: number; resultNo: string };
export type Pool = Lot & { nonconformanceNo: string };

export async function defectPoolFixture(x: LotOqcCancelFixture, posting: InventoryPostingService) {
  const code = async (suffix: string, parentId: bigint | null) => (await x.prisma.defect_code.upsert({
    where: { defect_code: `${SS_PREFIX}-LPL-${suffix}` }, update: {},
    create: { defect_code: `${SS_PREFIX}-LPL-${suffix}`, defect_name: `모으기 ${suffix}`, parent_defect_code_id: parentId },
  })).defect_code_id;
  const group = await code('G', null);
  const codes = [Number(await code('01', group)), Number(await code('02', group))];
  const judge = async (qty: number, codeIndex: number, extra: object) => {
    const lot = await x.makeLot();
    const body = await x.judge(lot.lotId, 'ACCEPTED', { defects: [{ defectCodeId: codes[codeIndex], defectQty: qty }], ...extra });
    return { ...(body as unknown as Omit<Judged, 'lot'> & { defectLot: Pool }), lot };
  };

  /** 첫 LOT 에서 빼서 불량 LOT 을 만든다. */
  const open = async (qty: number) => {
    const made = await judge(qty, 0, { removedQty: qty, businessDate: '2026-12-24' });
    return { first: made as Judged, pool: made.defectLot };
  };
  /** 다른 LOT 에서 뺀 불량을 그 불량 LOT 에 더한다 — 판정 저장이 모으기 전까지 시험이 같은 함수로 대신한다. */
  const add = async (pool: Lot, qty: number): Promise<Judged> => {
    const made = await judge(qty, 1, {});
    const [lotId, defectLotId, resultId] = [BigInt(made.lot.lotId), BigInt(pool.lotId), BigInt(made.inspectionResultId)];
    await x.prisma.$transaction(async (tx) => {
      const at = new Date();
      await exchangeLotStockWithin(tx, posting, {
        lotId, locationId: x.f.ids.loc1a, removedQty: new Prisma.Decimal(qty), defectLotId, refills: [], uomId: x.f.ids.uom, businessDate: '2026-12-24',
        occurredAt: at, sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: resultId, transactionNo: `${made.resultNo}-X`,
      });
      await tx.lot_oqc_removal.create({ data: {
        inspection_result_id: resultId, lot_id: lotId, location_id: x.f.ids.loc1a, defect_lot_id: defectLotId, removed_qty: qty, uom_id: x.f.ids.uom,
      } });
      await syncDefectPoolWithin(tx, defectLotId, at);
    });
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
  return { open, add, cancel, stockOf, poolState };
}
