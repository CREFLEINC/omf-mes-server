import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { expectedConsumption, splitByRegrind } from './expected-consumption';
import type { FinalCloseFacts } from './final-close-load';

/** 계약 `WorkOrderItemRequirement` — 품목 하나의 W/O 소요(재고 단위). */
export interface WorkOrderItemRequirement {
  itemId: number;
  itemCode: string;
  itemName: string;
  requiredQty: number | null;
  uomId: number;
  uomCode: string;
}

/**
 * W/O 품목별 소요(사용자 결정 2026-12-22 · POP 투입 「투입할 자재」) — 최종 마감 기대 소모와 같은 함수에 실적 대신 지시 수량을 넣는다.
 * 재생재는 최종 마감 대조처럼 그 W/O 가 가진 양 비율로 신재와 나눈다. 배포가 출고 요청을 만들 때의 소요(소포장 올림 전)와 같다.
 */
export async function itemRequirements(prisma: PrismaService, facts: FinalCloseFacts): Promise<WorkOrderItemRequirement[]> {
  const { order_qty: orderQty } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: facts.workOrderId }, select: { order_qty: true } });
  const expected = await expectedConsumption(prisma, {
    bomId: facts.bomId, baseQty: facts.baseQty, workOrderTypeCode: facts.workOrderTypeCode,
    routingOperationId: facts.routingOperationId, producedTotal: orderQty, today: localDate(new Date(), facts.timezone),
  });
  const required = await splitByRegrind(prisma, expected, facts.issuedLots.lots);
  if (required.size === 0) return [];
  const items = await prisma.item.findMany({
    where: { item_id: { in: [...required.keys()] } },
    select: { item_id: true, item_code: true, item_name: true, base_uom_id: true, uom: { select: { uom_code: true } } },
  });
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  return [...required].flatMap(([itemId, qty]) => {
    const item = itemOf.get(itemId);
    return item === undefined ? [] : [{
      itemId: Number(itemId), itemCode: item.item_code, itemName: item.item_name, requiredQty: qty?.toNumber() ?? null,
      uomId: Number(item.base_uom_id), uomCode: item.uom.uom_code,
    }];
  });
}
