import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { REGRIND_MAX_PCT, regrindLimit, regrindOf } from '../../core/bom';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { PrismaService } from '../../prisma/prisma.service';
import { expectedConsumption } from '../work-order/expected-consumption';
import type { MaterialConsumptionCreate } from './material-consumption.service';

/**
 * BOM 에 없는 품목을 재생재로 둔 신재의 BOM 줄(사용자 결정 2026-12-16 — 기록 품목은 재생재 그대로, BOM 줄은 신재).
 * 신재가 두 줄이면 `sequence_no` 첫 줄(자기 품목 투입과 같은 판정). 짝이 없으면 null.
 */
export async function regrindComponentOf(
  prisma: PrismaService,
  bomId: bigint,
  itemId: bigint,
): Promise<{ bomComponentId: bigint; virginItemId: bigint } | null> {
  const items = await prisma.bom_component.findMany({ where: { bom_id: bomId }, distinct: ['component_item_id'], select: { component_item_id: true } });
  const virginItemId = (await regrindOf(prisma, items.map((row) => row.component_item_id))).get(itemId);
  if (virginItemId === undefined) return null;
  const virgin = await prisma.bom_component.findFirst({
    where: { bom_id: bomId, component_item_id: virginItemId }, orderBy: { sequence_no: 'asc' }, select: { bom_component_id: true },
  });
  return virgin === null ? null : { bomComponentId: virgin.bom_component_id, virginItemId };
}

/** 재생재 상한이 읽는 W/O 칸. */
export interface RegrindWorkOrder {
  order_qty: Prisma.Decimal;
  work_order_type_code: string;
  routing_operation_id: bigint;
  production_plan: { bom_id: bigint; bom: { base_qty: Prisma.Decimal } } | null;
}

/**
 * 재생재 상한 — 이 W/O 에 투입한 재생재(취소 제외) + 이번 투입이 «W/O 수량 기준» 신재 필요량의 % 를 넘으면 400.
 * 필요량은 최종 마감의 기대 소모와 같은 셈(이 공정 BOM · 재고 단위)에 실적 대신 W/O 수량을 넣는다. 환산이 없어 못 세면
 * 막지 않는다 — 출고 피킹이 이미 같은 상한으로 막았다. 재생재 기본 단위는 신재와 같다(짝 조건).
 */
export async function assertRegrindInputRoom(
  prisma: PrismaService,
  body: Pick<MaterialConsumptionCreate, 'workOrderId' | 'itemId' | 'uomId' | 'inputQty'>,
  workOrder: RegrindWorkOrder,
  virginItemId: bigint,
  today: string,
): Promise<void> {
  const plan = workOrder.production_plan;
  const required = (await expectedConsumption(prisma, {
    bomId: plan?.bom_id ?? null, baseQty: plan?.bom.base_qty ?? null, workOrderTypeCode: workOrder.work_order_type_code,
    routingOperationId: workOrder.routing_operation_id, producedTotal: workOrder.order_qty, today,
  })).get(virginItemId);
  if (required == null) return;
  const regrind = await prisma.item.findUniqueOrThrow({ where: { item_id: BigInt(body.itemId) }, select: { base_uom_id: true } });
  if (regrind.base_uom_id !== BigInt(body.uomId)) throw one(field('uomId', ERROR_CODE.INVALID, '재생재는 재고 단위로 투입합니다.'));
  const { _sum } = await prisma.material_consumption.aggregate({
    where: { work_order_id: BigInt(body.workOrderId), item_id: BigInt(body.itemId), uom_id: regrind.base_uom_id, ...COUNTED_CONSUMPTION },
    _sum: { input_qty: true },
  });
  const limit = regrindLimit(required);
  const used = _sum.input_qty ?? new Prisma.Decimal(0);
  if (used.plus(body.inputQty).lte(limit)) return;
  throw one(field('inputQty', ERROR_CODE.REGRIND_OVER_LIMIT,
    `재생재는 필요량의 ${REGRIND_MAX_PCT}%(${limit.toNumber()})까지만 투입할 수 있습니다 — 투입한 재생재 ${used.toNumber()}.`));
}
