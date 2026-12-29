import { ERROR_CODE, field, one } from '../../common/errors';
import { LotRegistryService, PRODUCTION_LOT_TYPE, Tx, WIP_LOT_TYPE, WORK_ORDER_LOT_SOURCE, hasCurrentLot, nextMesLotNos } from '../../core/lot';
import { isLastOperation } from '../../core/work-order';
import { localDate } from '../../planning/production-plan/plan-window';
import { keepsReworkSourceLot } from '../work-order/rework-source-lot';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';

const refuse = (message: string) => one(field('newLot', ERROR_CODE.STATE_LOCKED, message));

/**
 * 실적을 담을 새 생산 LOT 하나를 W/O 의 LOT 크기로 만든다(사용자 결정 2026-12-29). 채우던 LOT 이 있으면 만들지 않는다 — 두 단말이 함께
 * 저장해도 덜 찬 LOT 이 둘 생기지 않는다. 대기 상태로 만들고, 실적을 처음 담을 때처럼 부르는 쪽이 활성·정상으로 올린다.
 * ⛔ W/O 를 잠근 «뒤»에 부른다.
 */
export async function openResultLot(
  tx: Tx, lots: LotRegistryService, input: { workOrderId: bigint; occurredAt: Date; appUserId: number | undefined },
): Promise<bigint> {
  const { workOrderId } = input;
  if ((await keepsReworkSourceLot(tx, workOrderId)) || (await isTrackingSystemWorkOrder(tx, workOrderId))) {
    throw refuse('이 W/O 에는 LOT 을 새로 만들 수 없습니다.');
  }
  if (await hasCurrentLot(tx, workOrderId)) throw refuse('채우던 LOT 이 있습니다. 현재 LOT 을 다시 불러와 주세요.');
  const row = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      lot_size: true, item_id: true, uom_id: true, routing_operation: true,
      production_plan: { select: {
        bom_id: true, bom: { select: { bom_version: true } },
        production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } },
      } },
    },
  });
  const plan = row.production_plan;
  if (row.lot_size === null || plan === null) throw refuse('LOT 크기가 없습니다. LOT 크기를 먼저 정해 주세요.');

  const { plant_id: plantId, plant } = plan.production_order;
  const last = await tx.lot.aggregate({
    where: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId }, _max: { work_order_lot_seq: true },
  });
  const [lot] = await lots.preIssueWithin(tx, {
    workOrderId,
    plantId: Number(plantId),
    itemId: Number(row.item_id),
    uomId: Number(row.uom_id),
    bomId: Number(plan.bom_id),
    bomVersion: plan.bom.bom_version,
    lotTypeCode: (await isLastOperation(tx, row.routing_operation)) ? PRODUCTION_LOT_TYPE : WIP_LOT_TYPE,
    lotNos: await nextMesLotNos(tx, Number(plantId), localDate(input.occurredAt, plant.timezone_code), 1),
    qtys: [row.lot_size],
    firstSeq: (last._max.work_order_lot_seq ?? 0) + 1,
  }, input.appUserId ?? null);
  return lot.lot_id;
}
