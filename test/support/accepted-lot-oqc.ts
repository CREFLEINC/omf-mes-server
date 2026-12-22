import { PrismaService } from '../../src/prisma/prisma.service';

/** LOT 자신의 OQC 를 합격으로 끝낸다 — OQC 합격 LOT 이 있어야 PDA 피킹 목록에 지시서가 보인다(omf-all-around#518). */
export async function acceptLotOqc(prisma: PrismaService, lotId: number | bigint): Promise<void> {
  const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lotId) } });
  const worker = await prisma.worker.findFirstOrThrow({ orderBy: { worker_id: 'asc' } });
  const at = new Date();
  await prisma.inspection_request.create({ data: {
    inspection_request_no: `${lot.lot_no}-OQC`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: lot.lot_id, lot_id: lot.lot_id,
    item_id: lot.item_id, target_qty: 1, uom_id: lot.uom_id, status_code: 'COMPLETED', requested_at: at,
    inspection_result: { create: {
      inspection_result_no: `${lot.lot_no}-OQC-R1`, inspected_qty: 1, accepted_qty: 1, uom_id: lot.uom_id, overall_judgment_code: 'ACCEPTED',
      inspector_id: worker.worker_id, inspected_at: at, confirmed_at: at, status_code: 'CONFIRMED', idempotency_key: `${lot.lot_no}-OQC-R1`,
    } },
  } });
}
