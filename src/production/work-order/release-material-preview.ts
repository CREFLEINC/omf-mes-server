import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { StockUomTable, loadStockUomTable, materialRequirements, stockUomLines } from '../../core/bom';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { bomComponentsMany } from './release-plan';

/** 계약 `WorkOrderMaterialRequirement` — 배포 확인 화면의 자재 소요 표 한 행(BOM 구성 행마다). */
export interface WorkOrderMaterialRequirement {
  bomComponentId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  bomQty: number;
  bomUomId: number;
  bomUomCode: string;
  stockUomId: number;
  stockUomCode: string;
  /** 재고 단위 소수 자릿수 — 화면이 직접 넣은 비율로 변환 수량을 보일 때 같은 자릿수로 올림한다. */
  stockUomScale: number;
  stockQty: number | null;
  conversionSource: 'ITEM' | 'COMMON' | 'NONE' | null;
  conversionRate: number | null;
  confirmationRequired: boolean;
}

/** 계약 `WorkOrderMaterialRequirementGroupList` 의 한 W/O. */
export interface WorkOrderMaterialRequirementGroup {
  workOrderId: number;
  items: WorkOrderMaterialRequirement[];
}

const PREVIEW_SELECT = {
  work_order_id: true,
  order_qty: true,
  routing_operation_id: true,
  work_order_type_code: true,
  production_plan: {
    select: {
      bom_id: true,
      bom: { select: { base_qty: true } },
      created_automatically: true,
      production_order: { select: { plant: { select: { timezone_code: true } } } },
    },
  },
} satisfies Prisma.work_orderSelect;
type PreviewRow = Prisma.work_orderGetPayload<{ select: typeof PREVIEW_SELECT }>;
type PlannedRow = PreviewRow & { production_plan: NonNullable<PreviewRow['production_plan']> };

const isPlanned = (row: PreviewRow): row is PlannedRow => row.production_plan !== null;

/**
 * `GET /production/work-orders/{id}/material-requirements` — 배포가 담을 자재를 배포와 «같은 규칙»으로 재고 단위까지 낸다.
 * 저장하지 않는다. 담을 BOM 행·소요식·환산이 배포(`releasePlan` · `releaseMaterials`)와 같아야 화면이 본 수량으로 배포된다.
 */
export async function releaseMaterialPreview(
  prisma: PrismaService,
  workOrderId: number,
): Promise<{ items: WorkOrderMaterialRequirement[] }> {
  const row = await prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: PREVIEW_SELECT });
  if (row === null) throw new NotFoundException('없는 MES W/O 입니다.');
  if (!isPlanned(row)) throw one(field('productionPlanId', ERROR_CODE.REQUIRED, '공장을 풀 계획이 없습니다(문의 040).'));
  const [group] = await previews(prisma, [row]);
  return { items: group.items };
}

/** 고른 W/O 들을 한 번에(사용자 결정 2026-12-26) — 없는 W/O 와 계획 없는 W/O 는 뺀다(단건의 404·400). */
export async function releaseMaterialPreviews(prisma: PrismaService, workOrderIds: readonly number[]): Promise<{ items: WorkOrderMaterialRequirementGroup[] }> {
  const rows = await prisma.work_order.findMany({ where: { work_order_id: { in: [...workOrderIds] } }, select: PREVIEW_SELECT });
  const rowOf = new Map(rows.filter(isPlanned).map((row) => [Number(row.work_order_id), row]));
  return { items: await previews(prisma, [...new Set(workOrderIds)].flatMap((id) => rowOf.get(id) ?? [])) };
}

async function previews(prisma: PrismaService, rows: readonly PlannedRow[]): Promise<WorkOrderMaterialRequirementGroup[]> {
  const components = await bomComponentsMany(prisma, rows.map((row) => ({ ...row, bom_id: row.production_plan.bom_id })));
  const required = rows.map((row, index) => materialRequirements(components[index], row.order_qty, row.production_plan.bom.base_qty));
  const itemIds = [...new Set(required.flat().map((line) => line.item_id))];
  // 품목 환산의 유효일은 공장 현지 오늘이다 — 현지 날짜가 같은 W/O 끼리 표 하나를 같이 쓴다.
  const now = new Date();
  const days = rows.map((row) => localDate(now, row.production_plan.production_order.plant.timezone_code));
  const [items, ...loaded] = await Promise.all([
    prisma.item.findMany({ where: { item_id: { in: itemIds } }, select: { item_id: true, item_code: true, item_name: true } }),
    ...[...new Set(days)].map(async (day) => [day, await loadStockUomTable(prisma, itemIds, day)] as const),
  ]);
  const itemOf = new Map(items.map((item) => [item.item_id, item]));
  const tableOf = new Map(loaded);
  return rows.map((row, index) => {
    const table = tableOf.get(days[index]) as StockUomTable;
    const uomCode = (uomId: bigint) => table.uoms.get(uomId)?.code ?? '';
    // 추적 시스템 W/O 는 라인이 있어도 출고요청을 만들지 않아 배포가 단위 확인을 건너뛴다(`releasePlan` 의 tracking) — 같게 낸다.
    const confirms = !row.production_plan.created_automatically;
    return {
      workOrderId: Number(row.work_order_id),
      items: stockUomLines(table, required[index]).map(({ line, bomQty, conversion }) => ({
        bomComponentId: Number(line.bom_component_id),
        itemId: Number(line.item_id),
        itemCode: itemOf.get(line.item_id)?.item_code ?? '',
        itemName: itemOf.get(line.item_id)?.item_name ?? '',
        bomQty: bomQty.toNumber(),
        bomUomId: Number(conversion.bomUomId),
        bomUomCode: uomCode(conversion.bomUomId),
        stockUomId: Number(conversion.stockUomId),
        stockUomCode: uomCode(conversion.stockUomId),
        stockUomScale: table.uoms.get(conversion.stockUomId)?.scale ?? 0,
        stockQty: conversion.stockQty?.toNumber() ?? null,
        conversionSource: conversion.source,
        conversionRate: conversion.rate?.toNumber() ?? null,
        confirmationRequired: confirms && conversion.source !== null,
      })),
    };
  });
}
