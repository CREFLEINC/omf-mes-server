import { Prisma } from '@prisma/client';

import { dynamicShortages, keptTransferQty, transferCoverage, transferKey } from '../../core/material-issue/planned-stock';
import { LineReadiness, lineReadiness } from '../../core/material-issue/readiness';
import { type StockShare, itemLevelShares } from '../../core/material-issue/stock-cover';
import { localDate } from '../../planning/production-plan/plan-window';

/**
 * 출고 요청의 화면 값(피처 003 · W-02-11) — 저장하지 않고 요청 줄·피킹·W/O 에서 푼다. 상태 다섯(research R-1):
 * 대기 = WAITING · 배포 = REGISTERED 이고 집은 것·출고 없음 · 진행 중 = REGISTERED 이고 있음 · 완료 = POSTED 또는
 * W/O 취소·마감으로 닫힘 · 취소 = CANCELLED. 줄이 모두 0 인 배포 요청은 피킹이 없어 「배포」다.
 * 진행 중인데 나머지가 이관으로 다 채워졌으면(`transferFilledRequests`) 더 나갈 것이 없어 「완료」로 보인다 — 저장 상태는 그대로다(#541).
 */

export const DISPLAY_STATUSES = ['WAITING', 'RELEASED', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];
const ZERO = new Prisma.Decimal(0);

/** 진행 — 줄에 기출고가 있거나 취소 안 된 피킹에서 집은 양이 있다. */
export const STARTED: Prisma.material_issue_requestWhereInput = {
  material_issue_request_line: {
    some: {
      OR: [
        { issued_qty: { gt: 0 } },
        { picking_line: { some: { picked_qty: { gt: 0 }, picking_order: { status_code: { not: 'CANCELLED' } } } } },
      ],
    },
  },
};

const STATUS_WHERE: Record<DisplayStatus, Prisma.material_issue_requestWhereInput> = {
  WAITING: { status_code: 'WAITING' },
  RELEASED: { status_code: 'REGISTERED', closed_at: null, NOT: STARTED },
  IN_PROGRESS: { AND: [{ status_code: 'REGISTERED', closed_at: null }, STARTED] },
  DONE: { OR: [{ status_code: 'POSTED' }, { closed_at: { not: null } }] },
  CANCELLED: { status_code: 'CANCELLED' },
};

/** `filled` — `transferFilledRequests` 의 요청. 「진행 중」에서 빼고 「완료」에 넣는다. */
export function displayStatusWhere(codes: readonly DisplayStatus[], filled: ReadonlySet<bigint>): Prisma.material_issue_requestWhereInput {
  const ids = [...filled];
  const where = {
    ...STATUS_WHERE,
    IN_PROGRESS: { AND: [STATUS_WHERE.IN_PROGRESS, { material_issue_request_id: { notIn: ids } }] },
    DONE: { OR: [STATUS_WHERE.DONE, { material_issue_request_id: { in: ids } }] },
  };
  return { OR: codes.map((code) => where[code]) };
}

/**
 * 나머지가 이관으로 다 채워진 진행 중 통째 요청 — 모든 줄이 「출고 + 실제로 받은 이관 ≥ 요청」이고, 집었지만 아직 출고하지 않은 양이 없다.
 * 이관 예정은 아직 받은 것이 아니라 세지 않는다. 저장하지 않아 이관을 취소하면 다시 「진행 중」이다(#541).
 */
export async function transferFilledRequests(db: Prisma.TransactionClient, requestIds?: readonly bigint[]): Promise<Set<bigint>> {
  const rows = await db.material_issue_request.findMany({
    where: {
      AND: [STATUS_WHERE.IN_PROGRESS], whole_lot: true, work_order_id: { not: null },
      ...(requestIds === undefined ? {} : { material_issue_request_id: { in: [...requestIds] } }),
    },
    select: {
      material_issue_request_id: true, work_order_id: true,
      material_issue_request_line: {
        select: {
          material_issue_request_line_id: true, requested_qty: true, issued_qty: true,
          picking_line: { where: { picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true } },
        },
      },
    },
  });
  const covered = await transferCoverage(db, rows.flatMap((row) => row.work_order_id ?? []), { ignorePlans: true });
  if (covered.size === 0) return new Set();
  return new Set(rows.filter((row) => row.material_issue_request_line.every((line) => {
    const picked = line.picking_line.reduce((sum, p) => sum.plus(p.picked_qty), ZERO);
    return picked.lte(line.issued_qty) && line.issued_qty.plus(covered.get(line.material_issue_request_line_id) ?? ZERO).gte(line.requested_qty);
  })).map((row) => row.material_issue_request_id));
}

/** 이름 칸까지 한 질의로 — 목록이 줄마다·행마다 다시 읽지 않는다. */
export const DERIVED_INCLUDE = {
  requested_worker: { select: { worker_no: true, worker_name: true } },
  source_warehouse: { select: { warehouse_name: true, plant: { select: { timezone_code: true } } } },
  location: {
    select: { location_code: true, location_name: true, alias_name: true, system_role_code: true, warehouse_id: true, warehouse: { select: { warehouse_name: true } } },
  },
  work_order: {
    select: {
      work_order_no: true,
      planned_start_at: true,
      production_plan_id: true,
      production_plan: { select: { plan_no: true, production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  },
  material_issue_request_line: {
    select: {
      material_issue_request_line_id: true,
      item_id: true,
      uom_id: true,
      requested_qty: true,
      issued_qty: true,
      shortage_qty: true,
      item: { select: { item_code: true, item_name: true } },
      uom: { select: { uom_code: true } },
      picking_line: { where: { picking_order: { status_code: { not: 'CANCELLED' } } }, select: { picked_qty: true, planned_qty: true, recommended: true } },
    },
  },
} satisfies Prisma.material_issue_requestInclude;

export type DerivedRow = Prisma.material_issue_requestGetPayload<{ include: typeof DERIVED_INCLUDE }>;

export interface LineDerived {
  itemCode: string;
  itemName: string;
  uomCode: string;
  pickedQty: number;
  outstandingQty: number;
  /**
   * 저장 부족(만들 때 줄인 양) + 생산 창고에서 나가는 활성 줄이면 준비 상태의 부족(W/O 배포 자재 부족 개편 ·
   * 자재창고에도 없는 양 + 채울 날이 지났는데 아직 안 온 양). 그 줄의 동적 부족은 0 이다.
   */
  shortageQty: number;
  /** 그 생산 창고로 들어오는 중인 보충 가운데 이 줄 몫(출고 작업일 이른 줄부터). 그 밖 줄은 0. */
  incomingQty: number;
  dynamicShortageQty: number;
  /** 품목 단위 지시서로 나가는 줄의 남은 양 가운데 자재 창고 재고로 못 채우는 양(사용자 결정 2026-12-26). 그 밖 줄은 0. */
  noStockQty: number;
  /** 그 W/O 가 이 품목으로 넘겨받은 양(취소 안 된 넘김 합 · W/O 자재 넘김) — 예정(요청 − 집은 양)에서 이만큼 빠진다. */
  transferredInQty: number;
  /** 통째 줄(피처 021 FR-021)만 — 출고 예정(출고 뒤에는 출고)·초과. 그 밖 줄은 null. */
  plannedIssueQty: number | null;
  excessQty: number | null;
}

export interface RequestDerived {
  displayStatus: DisplayStatus;
  /** PDA 에서 요청한 작업자 — 계정이 요청했거나 자동 보충이면 null. 자재 창고 담당자가 누구에게 물을지 본다. */
  requestedWorkerNo: string | null;
  requestedWorkerName: string | null;
  sourceWarehouseName: string | null;
  /** 창고 보충 요청(피처 004)은 W/O 가 없어 W/O·계획·생산일 칸이 null 이다. */
  workOrderNo: string | null;
  productionDate: string | null;
  productionPlanId: number | null;
  productionPlanNo: string | null;
  destinationLocationName?: string;
  /** 입고지 코드 · 별칭 · 서버가 둔 위치의 역할(omf-all-around#268) — 관리웹이 「코드 · 별칭」 또는 역할 이름으로 보인다. */
  destinationLocationCode?: string;
  destinationLocationAliasName?: string | null;
  destinationLocationSystemRoleCode?: string | null;
  destinationWarehouseId?: number;
  destinationWarehouseName?: string;
  lineCount: number;
  /** 줄 shortageQty 의 합. */
  shortageQtyTotal: number;
  /** 줄에 배분된 동적 부족(예정 > 가용)의 합 — 「부족 N」 = 둘의 합. */
  dynamicShortageQtyTotal: number;
  lines: Map<bigint, LineDerived>;
}

export interface LineShortages {
  dynamic: Map<bigint, Prisma.Decimal>;
  readiness: Map<bigint, LineReadiness>;
  /** W/O 가 품목마다 넘겨받은 양 — 열쇠는 `transferKey`. */
  received: Map<string, Prisma.Decimal>;
  /** 통째 요청 줄마다 받은 넘김·이관 예정으로 채워진 양(`transferCoverage`) — 집기 전 출고 예정에서 뺀다. */
  covered: Map<bigint, Prisma.Decimal>;
  /** 품목 단위 줄마다 나눈 재고. */
  shares: Map<bigint, StockShare>;
  /** 나머지가 이관으로 다 채워진 요청(`transferFilledRequests`). */
  filled: Set<bigint>;
}

/** 동적 부족과 준비 상태를 줄마다. 출발 창고가 있는 활성 요청만 해당한다 — 쓸 일이 없으면 읽지 않는다. */
export async function lineShortages(db: Prisma.TransactionClient, rows: readonly DerivedRow[]): Promise<LineShortages> {
  const dynamic = new Map<bigint, Prisma.Decimal>();
  const received = await keptTransferQty(db, rows.flatMap((row) => (row.work_order_id === null ? [] : [row.work_order_id])));
  const wholeLotOrders = rows.flatMap((row) => (row.whole_lot && row.work_order_id !== null ? [row.work_order_id] : []));
  const covered = wholeLotOrders.length === 0 ? new Map<bigint, Prisma.Decimal>() : await transferCoverage(db, wholeLotOrders);
  if (!rows.some((row) => row.source_warehouse_id !== null && ['WAITING', 'REGISTERED'].includes(row.status_code) && row.closed_at === null)) {
    return { dynamic, readiness: new Map(), received, covered, shares: new Map(), filled: new Set() };
  }
  const [shortages, readiness, shares, filled] = await Promise.all([
    dynamicShortages(db, {}), lineReadiness(db, {}), itemLevelShares(db, [...new Set(rows.flatMap((row) => row.source_warehouse_id ?? []))]),
    transferFilledRequests(db, rows.map((row) => row.material_issue_request_id)),
  ]);
  for (const shortage of shortages) {
    for (const line of shortage.lines) {
      if (readiness.has(line.requestLineId)) continue;
      dynamic.set(line.requestLineId, (dynamic.get(line.requestLineId) ?? ZERO).plus(line.shortageQty));
    }
  }
  return { dynamic, readiness, received, covered, shares, filled };
}

export function derive(row: DerivedRow, shortages: LineShortages): RequestDerived {
  const lines = new Map<bigint, LineDerived>();
  const picking = row.material_issue_request_line.some((line) => line.picking_line.some((p) => p.picked_qty.gt(0)));
  let started = false;
  let stored = ZERO;
  let dynamicTotal = ZERO;
  for (const line of row.material_issue_request_line) {
    const picked = line.picking_line.reduce((sum, p) => sum.plus(p.picked_qty), ZERO);
    const dyn = shortages.dynamic.get(line.material_issue_request_line_id) ?? ZERO;
    const ready = shortages.readiness.get(line.material_issue_request_line_id);
    const shortage = line.shortage_qty.plus(ready?.shortageQty ?? ZERO);
    if (picked.gt(0) || line.issued_qty.gt(0)) started = true;
    stored = stored.plus(shortage);
    dynamicTotal = dynamicTotal.plus(dyn);
    lines.set(line.material_issue_request_line_id, {
      itemCode: line.item.item_code,
      itemName: line.item.item_name,
      uomCode: line.uom.uom_code,
      pickedQty: picked.toNumber(),
      outstandingQty: Prisma.Decimal.max(line.requested_qty.minus(line.issued_qty), ZERO).toNumber(),
      shortageQty: shortage.toNumber(),
      incomingQty: (ready?.incomingQty ?? ZERO).toNumber(),
      dynamicShortageQty: dyn.toNumber(),
      noStockQty: (shortages.shares.get(line.material_issue_request_line_id)?.noStockQty ?? ZERO).toNumber(),
      transferredInQty: (row.work_order_id === null ? ZERO : shortages.received.get(transferKey(row.work_order_id, line.item_id, line.uom_id)) ?? ZERO).toNumber(),
      ...plannedIssue(row.whole_lot, line, picking, shortages.covered.get(line.material_issue_request_line_id) ?? ZERO),
    });
  }
  const workOrder = row.work_order;
  const timezone = workOrder?.production_plan?.production_order.plant.timezone_code ?? null;
  const plannedStart = workOrder?.planned_start_at ?? null;
  return {
    displayStatus: shortages.filled.has(row.material_issue_request_id) ? 'DONE' : statusOf(row, started),
    requestedWorkerNo: row.requested_worker?.worker_no ?? null,
    requestedWorkerName: row.requested_worker?.worker_name ?? null,
    sourceWarehouseName: row.source_warehouse?.warehouse_name ?? null,
    workOrderNo: workOrder?.work_order_no ?? null,
    productionDate: plannedStart === null || timezone === null ? null : localDate(plannedStart, timezone),
    productionPlanId: workOrder?.production_plan_id == null ? null : Number(workOrder.production_plan_id),
    productionPlanNo: workOrder?.production_plan?.plan_no ?? null,
    ...(row.location === null ? {} : {
      destinationLocationName: row.location.location_name,
      destinationLocationCode: row.location.location_code,
      destinationLocationAliasName: row.location.alias_name,
      destinationLocationSystemRoleCode: row.location.system_role_code,
      destinationWarehouseId: Number(row.location.warehouse_id),
      destinationWarehouseName: row.location.warehouse.warehouse_name,
    }),
    lineCount: row.material_issue_request_line.length,
    shortageQtyTotal: stored.toNumber(),
    dynamicShortageQtyTotal: dynamicTotal.toNumber(),
    lines,
  };
}

/**
 * 통째 줄의 출고 예정 — 나갔으면 출고, 피킹이 있으면(요청 단위 · 두 방식을 섞지 않는다) 집은 합, 아니면 창고에서 나갈 양(요청 − 받은
 * 넘김·이관 예정 몫). 무엇이 나갈지는 집을 때 정해진다(품목 단위 피킹 1단계 ③ — 추천 줄이 없다).
 */
function plannedIssue(
  wholeLot: boolean,
  line: DerivedRow['material_issue_request_line'][number],
  picking: boolean,
  covered: Prisma.Decimal,
): { plannedIssueQty: number | null; excessQty: number | null } {
  if (!wholeLot) return { plannedIssueQty: null, excessQty: null };
  const planned = line.issued_qty.gt(0)
    ? line.issued_qty
    : picking
      ? line.picking_line.reduce((sum, p) => sum.plus(p.picked_qty), ZERO)
      : Prisma.Decimal.max(line.requested_qty.minus(covered), ZERO);
  return { plannedIssueQty: planned.toNumber(), excessQty: Prisma.Decimal.max(planned.minus(line.requested_qty), ZERO).toNumber() };
}

function statusOf(row: DerivedRow, started: boolean): DisplayStatus {
  if (row.status_code === 'CANCELLED') return 'CANCELLED';
  if (row.status_code === 'POSTED' || row.closed_at !== null) return 'DONE';
  if (row.status_code === 'WAITING') return 'WAITING';
  return started ? 'IN_PROGRESS' : 'RELEASED';
}
