import { Prisma } from '@prisma/client';

import { toDateString } from '../common/master';
import type { components } from '../contracts/logistics';

export type DemandWorkOrderView = components['schemas']['DemandWorkOrder'];

/** 출고 요청 줄 하나 — 요청 머리에 W/O 가 있으면 줄마다 적지 않아 요청 id 도 있어야 안다. */
export interface RequestLineRef {
  requestId: bigint;
  requestLineId: bigint;
}

export interface DemandWorkOrders {
  ofRequest(requestId: bigint): DemandWorkOrderView[];
  ofLines(lines: readonly RequestLineRef[]): DemandWorkOrderView[];
}

type Db = Pick<Prisma.TransactionClient, 'material_issue_request' | 'material_issue_request_line_demand' | 'work_order' | 'picking_line'>;

/**
 * 출고 요청 · 요청 줄이 어느 W/O 에서 쓸 자재인가(사용자 결정 2026-12-25) — 생산일이 이른 순, 취소한 W/O 는 뺀다.
 * W/O 출고 요청과 추적 W/O 배포 요청은 요청 머리의 W/O 하나, 창고 보충은 만들 때 줄마다 적어 둔 W/O 다.
 */
export async function demandWorkOrders(db: Db, requestIds: readonly bigint[]): Promise<DemandWorkOrders> {
  const ids = [...new Set(requestIds)];
  if (ids.length === 0) return { ofRequest: () => [], ofLines: () => [] };
  const [requests, demands] = await Promise.all([
    db.material_issue_request.findMany({
      where: { material_issue_request_id: { in: ids } },
      select: { material_issue_request_id: true, work_order_id: true, demand_work_order_id: true },
    }),
    db.material_issue_request_line_demand.findMany({
      where: { material_issue_request_line: { material_issue_request_id: { in: ids } } },
      select: {
        work_order_id: true, material_issue_request_line_id: true,
        material_issue_request_line: { select: { material_issue_request_id: true } },
      },
    }),
  ]);
  const byRequest = new Map<bigint, bigint[]>();
  const byLine = new Map<bigint, bigint[]>();
  const add = (map: Map<bigint, bigint[]>, key: bigint, id: bigint) => map.set(key, [...(map.get(key) ?? []), id]);
  const headOf = new Map<bigint, bigint>();
  for (const row of requests) {
    const head = row.work_order_id ?? row.demand_work_order_id;
    if (head !== null) headOf.set(row.material_issue_request_id, head);
  }
  for (const row of demands) {
    add(byRequest, row.material_issue_request_line.material_issue_request_id, row.work_order_id);
    add(byLine, row.material_issue_request_line_id, row.work_order_id);
  }
  const views = await workOrderViews(db, [...headOf.values(), ...demands.map((row) => row.work_order_id)]);
  const pick = (workOrderIds: readonly bigint[]) => {
    const wanted = new Set(workOrderIds.map(Number));
    return wanted.size === 0 ? [] : views.filter((view) => wanted.has(view.workOrderId));
  };
  const idsOf = (requestId: bigint, stored: bigint[] | undefined): bigint[] => {
    const head = headOf.get(requestId);
    return head === undefined ? (stored ?? []) : [head];
  };
  return {
    ofRequest: (requestId) => pick(idsOf(requestId, byRequest.get(requestId))),
    ofLines: (lines) => pick(lines.flatMap((line) => idsOf(line.requestId, byLine.get(line.requestLineId)))),
  };
}

/** 출고 라벨 — 피킹 라인에서 요청 줄로 거슬러 간다. 출하 피킹이거나 요청 줄이 없으면 빈 목록. */
export async function demandWorkOrdersByPickingLine(
  db: Db,
  pickingLineIds: readonly bigint[],
): Promise<(pickingLineIds: readonly bigint[]) => DemandWorkOrderView[]> {
  const ids = [...new Set(pickingLineIds)];
  const lines = ids.length === 0 ? [] : await db.picking_line.findMany({
    where: { picking_line_id: { in: ids } },
    select: {
      picking_line_id: true, material_issue_request_line_id: true,
      material_issue_request_line: { select: { material_issue_request_id: true } },
    },
  });
  const refOf = new Map<bigint, RequestLineRef>();
  for (const line of lines) {
    if (line.material_issue_request_line_id === null || line.material_issue_request_line === null) continue;
    refOf.set(line.picking_line_id, {
      requestId: line.material_issue_request_line.material_issue_request_id, requestLineId: line.material_issue_request_line_id,
    });
  }
  const demand = await demandWorkOrders(db, [...refOf.values()].map((ref) => ref.requestId));
  return (wanted) => demand.ofLines(wanted.flatMap((id) => refOf.get(id) ?? []));
}

async function workOrderViews(db: Db, workOrderIds: readonly bigint[]): Promise<DemandWorkOrderView[]> {
  if (workOrderIds.length === 0) return [];
  const rows = await db.work_order.findMany({
    where: { work_order_id: { in: [...new Set(workOrderIds)] }, status_code: { not: 'CANCELLED' } },
    select: {
      work_order_id: true, work_order_no: true, planned_start_at: true,
      production_plan: { select: { plan_date: true } },
      production_line: { select: { production_line_id: true, line_code: true, line_name: true, name_vi: true } },
      item: { select: { item_id: true, item_code: true, item_name: true, name_vi: true } },
    },
    orderBy: [{ planned_start_at: { sort: 'asc', nulls: 'last' } }, { work_order_id: 'asc' }],
  });
  return rows.map((row) => ({
    workOrderId: Number(row.work_order_id),
    workOrderNo: row.work_order_no,
    planDate: toDateString(row.production_plan?.plan_date ?? null),
    plannedStartAt: row.planned_start_at?.toISOString() ?? null,
    productionLine: row.production_line === null ? null : {
      productionLineId: Number(row.production_line.production_line_id), lineCode: row.production_line.line_code,
      lineName: row.production_line.line_name, nameVi: row.production_line.name_vi,
    },
    item: row.item === null ? null : {
      itemId: Number(row.item.item_id), itemCode: row.item.item_code, itemName: row.item.item_name, nameVi: row.item.name_vi,
    },
  }));
}
