import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { loadStockUomTable, materialRequirements, regrindLimit, regrindOf, stockUomLines } from '../../core/bom';
import { availableQty, plannedLines } from '../../core/material-issue/planned-stock';
import { plantInProcessWarehouses, plantProductionWarehouses } from '../../core/material-issue/production-warehouse';
import { localDate } from '../production-plan/plan-window';

const MATERIAL_WAREHOUSE = 'MATERIAL';
/** 창고 보충 요청은 같은 창고들 사이에서 옮길 뿐이라 앞선 출고 예정에 넣지 않는다. */
const WORK_ORDER_REQUEST = 'WORK_ORDER';
const ZERO = new Prisma.Decimal(0);

export interface MaterialAvailabilityBody {
  plantId: number;
  lines: { bomComponentId: number; quantity: number }[];
}

export type MaterialAvailabilityStatus = 'ENOUGH' | 'SHORT' | 'NOT_COMPARABLE';

export interface MaterialAvailabilityLine {
  bomComponentId: number;
  quantity: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  requiredQty: number;
  bomUomCode: string;
  stockUomCode: string;
  requiredStockQty: number | null;
  availableQty: number;
  plannedIssueQty: number;
  statusCode: MaterialAvailabilityStatus;
}

/**
 * 생산계획 화면의 BOM 구성 자재 가용 수량·부족 판정(omf-all-around#320). 저장하지 않는다.
 *
 * 필요 수량은 배포와 «같은 함수»(`materialRequirements` → `stockUomLines`)로 재고 단위까지 낸다 — 배포 확인의
 * 출고 기준 소요량과 어긋나지 않게. 가용은 피킹이 집을 수 있는 잔액 합(`availableQty`)이다. 창고는 공장의 자재창고와 생산창고(`plantProductionWarehouses`), 그리고 재공창고다 —
 * 재공에 있는 반제품은 출고 없이 바로 투입되므로 쓸 수 있는 양이다(사용자 결정 2026-12-08).
 * 같은 창고들에서 앞선 W/O 출고 요청이 아직 가져가지 않은 양은 가용에서 빼지 않고 따로 싣되, 판정은 그만큼 빼고 한다 —
 * 이미 다른 W/O 몫이라 쓸 수 없다(사용자 결정 2026-12-28).
 */
export async function materialAvailability(
  client: Prisma.TransactionClient,
  body: MaterialAvailabilityBody,
  scope: bigint[] | null,
): Promise<{ items: MaterialAvailabilityLine[] }> {
  const plantId = BigInt(body.plantId);
  const componentIds = [...new Set(body.lines.map((line) => BigInt(line.bomComponentId)))];
  const [plant, components] = await Promise.all([
    client.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } }),
    client.bom_component.findMany({
      where: { bom_component_id: { in: componentIds } },
      select: {
        bom_component_id: true,
        component_item_id: true,
        uom_id: true,
        required_qty: true,
        bom: { select: { base_qty: true } },
        item: { select: { item_code: true, item_name: true } },
      },
    }),
  ]);
  const componentOf = new Map(components.map((row) => [row.bom_component_id, row]));

  const errors: ErrorItem[] = [];
  if (plant === null) errors.push({ scope: 'field', field: 'plantId', code: ERROR_CODE.INVALID, message: '없는 공장입니다.' });
  body.lines.forEach((line, index) => {
    const component = componentOf.get(BigInt(line.bomComponentId));
    if (component === undefined) {
      errors.push({ scope: 'field', field: `lines[${index}].bomComponentId`, code: ERROR_CODE.INVALID, message: '없는 BOM 구성 행입니다.' });
    }
  });
  if (plant === null || errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  if (scope !== null && !scope.includes(plantId)) {
    throw new ContractException(HttpStatus.FORBIDDEN, [
      { scope: 'field', field: 'plantId', code: ERROR_CODE.PERMISSION_DENIED, message: '이 공장에 대한 데이터 권한이 없습니다.' },
    ]);
  }

  const itemIds = [...new Set(components.map((row) => row.component_item_id))];
  const regrindToVirgin = await regrindOf(client, itemIds);
  const [table, { available, planned }] = await Promise.all([
    loadStockUomTable(client, itemIds, localDate(new Date(), plant.timezone_code)),
    plantStock(client, plantId, [...itemIds, ...regrindToVirgin.keys()]),
  ]);
  const regrindStock = new Map([...regrindToVirgin].map(([regrind, virgin]) => [virgin, available.get(regrind) ?? ZERO]));

  const uomCode = (uomId: bigint) => table.uoms.get(uomId)?.code ?? '';
  return {
    items: body.lines.flatMap((request) => {
      const component = componentOf.get(BigInt(request.bomComponentId));
      if (component === undefined) return []; // 위 검증에서 400 — 여기 오지 않는다.
      const [line] = materialRequirements([component], new Prisma.Decimal(request.quantity), component.bom.base_qty);
      const required = line ?? {
        line_no: 1,
        bom_component_id: component.bom_component_id,
        item_id: component.component_item_id,
        requested_qty: new Prisma.Decimal(0),
        uom_id: component.uom_id,
      };
      const [{ bomQty, conversion }] = stockUomLines(table, [required]);
      const stockQty = conversion.stockQty;
      // 재생재는 신재 필요량의 90% 까지 신재 가용에 더한다(사용자 결정 2026-12-16 · 피킹이 대신 내준다).
      const regrind = stockQty === null ? ZERO : Prisma.Decimal.min(regrindStock.get(component.component_item_id) ?? ZERO, regrindLimit(stockQty));
      const free = (available.get(component.component_item_id) ?? ZERO).plus(regrind);
      const plannedIssue = planned.get(component.component_item_id) ?? ZERO;
      return {
        bomComponentId: request.bomComponentId,
        quantity: request.quantity,
        itemId: Number(component.component_item_id),
        itemCode: component.item.item_code,
        itemName: component.item.item_name,
        requiredQty: bomQty.toNumber(),
        bomUomCode: uomCode(conversion.bomUomId),
        stockUomCode: uomCode(conversion.stockUomId),
        requiredStockQty: stockQty?.toNumber() ?? null,
        availableQty: free.toNumber(),
        plannedIssueQty: plannedIssue.toNumber(),
        statusCode: stockQty === null ? 'NOT_COMPARABLE' : free.minus(plannedIssue).gte(stockQty) ? 'ENOUGH' : 'SHORT',
      };
    }),
  };
}

/**
 * 공장 자재창고 + 생산창고 + 재공창고의 품목별 쓸 수 있는 잔액 합(보류·불량 제외)과, 그 창고들이 출발지인 W/O 출고 요청의 예정 합.
 * 창고가 없으면 묻지 않는다.
 */
export async function plantStock(
  client: Prisma.TransactionClient, plantId: bigint, itemIds: bigint[],
): Promise<{ available: Map<bigint, Prisma.Decimal>; planned: Map<bigint, Prisma.Decimal> }> {
  const [materialWarehouses, productionWarehouses, inProcessWarehouses] = await Promise.all([
    client.warehouse.findMany({
      where: { plant_id: plantId, is_active: true, warehouse_type_code: MATERIAL_WAREHOUSE },
      select: { warehouse_id: true },
    }),
    plantProductionWarehouses(client, plantId),
    plantInProcessWarehouses(client, plantId),
  ]);
  const warehouseIds = [...new Set([...materialWarehouses.map((row) => row.warehouse_id), ...productionWarehouses, ...inProcessWarehouses])];
  const available = new Map<bigint, Prisma.Decimal>();
  const planned = new Map<bigint, Prisma.Decimal>();
  if (warehouseIds.length === 0) return { available, planned };
  const [stock, lines] = await Promise.all([
    availableQty(client, warehouseIds, itemIds),
    plannedLines(client, { warehouseIds, itemIds, requestTypeCode: WORK_ORDER_REQUEST }),
  ]);
  for (const [key, qty] of stock) {
    const itemId = BigInt(key.split(':')[1]);
    available.set(itemId, (available.get(itemId) ?? ZERO).plus(qty));
  }
  for (const line of lines) planned.set(line.itemId, (planned.get(line.itemId) ?? ZERO).plus(line.plannedQty));
  return { available, planned };
}
