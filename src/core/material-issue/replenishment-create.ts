import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../document-state';
import { PickingHandoverNotifier } from '../picking';
import { type ArrivalDeadline, earliestDeadline, workOrderDeadlines } from './arrival-deadline';
import { availableQty, lockPairs, pairKey, plannedLines, sumPlanned } from './planned-stock';
import { fitToPackage, requestUnits, type RequestUnit } from './package-rounding';
import { MaterialIssueReleaser } from './release-request';
import { recordRequestAudit, type RequestAuditWorker } from './request-lifecycle';

/**
 * 창고 보충 요청 만들기(피처 004 · research R-3) — 직접 요청(W-02-12)과 자동 보충 러너가 같은 함수를 탄다.
 *
 * 줄을 출고 자재 창고별로 묶어(FR-007) 창고마다 요청 한 장. (출고 자재 창고, 품목) 쌍을 잠근 뒤 쓸 수 있는 양
 * (가용 − 예정)까지만 요청하고 넘는 양은 줄의 부족으로 남긴다. 쓸 수 있는 양이 0 인 줄은 만들지 않는다(건너뛴 줄).
 * W/O 가 부른 몫(`demandQty`)은 재고와 상관없이 전부 요청한다 — 자재가 들어오면 그때 찍는다(사용자 결정 2026-12-26).
 * 만든 요청은 같은 트랜잭션에서 배포한다(003 `MaterialIssueReleaser` — 품목 단위 피킹 지시·인계 알림, 담당자 없음).
 *
 * ⛔ 채번은 부르는 쪽이 트랜잭션 밖에서 `sourceGroups` 수만큼 한다 — 안에서 부르면 한 요청이 커넥션을 둘 쥔다. 못 쓴 번호는 결번이다.
 * 모든 줄을 건너뛰면 요청이 없다 — 그 판단(409 인지 실행 기록인지)은 부르는 쪽 몫이다.
 */

const ZERO = new Prisma.Decimal(0);

export interface ReplenishmentLine {
  itemId: bigint;
  uomId: bigint;
  requestedQty: Prisma.Decimal;
  sourceWarehouseId: bigint;
  /** `requestedQty` 가운데 W/O 부족분 — 자재 창고에 재고가 없어도 요청한다. 비우면 있는 만큼만이다. */
  demandQty?: Prisma.Decimal;
  /** 이 줄을 부른 W/O — 자재창고 화면에 보이기만 한다. 자재를 그 W/O 몫으로 잡지 않는다(사용자 결정 2026-12-25). */
  demandWorkOrderIds?: readonly bigint[];
}

export interface ReplenishmentCreateInput {
  productionWarehouseId: bigint;
  destinationLocationId: bigint;
  /** 공장 현지 오늘(YYYY-MM-DD) — 출고 작업일. */
  issueWorkDate: string;
  origin: 'DIRECT' | 'AUTO';
  runId?: bigint | null;
  lines: ReplenishmentLine[];
  remarks?: string | null;
  /** 도착 기한을 정할 W/O — 비우면 요청을 일으킨 W/O(`demandWorkOrderId`), 없으면 줄을 부른 W/O(`demandWorkOrderIds`)다. */
  deadlineWorkOrderIds?: readonly bigint[];
  /** 이 요청을 일으킨 W/O — 추적 W/O 배포 때. 그 W/O 로 소모되지 않는다(소모는 W/O 출고 요청의 `work_order_id`). */
  demandWorkOrderId?: bigint | null;
  actorId: number | null;
  /** 생산 창고 PDA 요청 — 계정(`actorId`)이 없고 작업자가 요청자다. */
  worker?: RequestAuditWorker;
  now: Date;
  /** 품목 → 지금 모자란 W/O 부족분. 재고 쌍을 잠근 뒤 불러 `demandQty` 를 줄인다 — 동시에 두 번 요청해도 재고 없는 양이 두 번 쌓이지 않는다. */
  openDemand?: (tx: Prisma.TransactionClient) => Promise<ReadonlyMap<bigint, Prisma.Decimal>>;
  /** 러너가 현장 새벽에 배포할 때만 — 인계 알림 Zalo 를 미룬다(003 FR-021a). */
  zaloNotBefore?: Date;
}

export interface ReplenishmentNumbers {
  requestNos: string[];
  pickingNos: string[];
}

export interface CappedLine {
  line: ReplenishmentLine;
  requested: Prisma.Decimal;
  shortage: Prisma.Decimal;
  freeQty: Prisma.Decimal;
  /** 소포장·대차 배수로 맞춰 요청이 필요 수량보다 커진 줄인가 — 그 줄만 `required_qty` 를 남긴다. */
  fitted?: boolean;
  /** 소포장으로 맞춘 줄만 — 요청 줄의 `package_qty`. */
  packageQty?: Prisma.Decimal | null;
  /** 대차로 나르는 품목이면 늘 — 요청 줄의 `cart_load_qty`. */
  cartLoadQty?: Prisma.Decimal | null;
}

export interface ReplenishmentCreated {
  /** 출고 자재 창고 순. */
  requests: { requestId: bigint; sourceWarehouseId: bigint; lines: CappedLine[] }[];
  /** 쓸 수 있는 양이 0 이라 만들지 않은 줄. */
  skippedLines: CappedLine[];
}

/** 출고 자재 창고별 묶음 수 = 요청 장 수의 최대 — 채번할 수. */
export function sourceGroups(lines: readonly ReplenishmentLine[]): bigint[] {
  return [...new Set(lines.map((line) => line.sourceWarehouseId))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * 줄마다 요청 = max(W/O 부족분, min(요청, 쓸 수 있는 양)), 부족 = 나머지. 쓸 수 있는 양 = max(가용 − 예정, 0).
 * 같은 쌍이 두 줄이면 앞 줄이 먼저 쓴다(직접 요청은 막고, 러너는 만들지 않는다).
 */
export function planLines(
  lines: readonly ReplenishmentLine[],
  available: ReadonlyMap<string, Prisma.Decimal>,
  planned: ReadonlyMap<string, Prisma.Decimal>,
  units: ReadonlyMap<bigint, RequestUnit> = new Map(),
): { kept: CappedLine[]; skipped: CappedLine[] } {
  const used = new Map<string, Prisma.Decimal>();
  const kept: CappedLine[] = [];
  const skipped: CappedLine[] = [];
  for (const line of lines) {
    const key = pairKey(line.sourceWarehouseId, line.itemId);
    const free = Prisma.Decimal.max((available.get(key) ?? ZERO).minus(planned.get(key) ?? ZERO).minus(used.get(key) ?? ZERO), ZERO);
    // 소포장(대차 품목은 대차) 배수로 맞춘 양을 가용에서 자른다. 부족은 필요 수량 기준이다 — 맞춤 때문에 부족이 생기지 않는다.
    const fit = fitToPackage(line.requestedQty, line.uomId, units.get(line.itemId));
    const demand = fitToPackage(line.demandQty ?? ZERO, line.uomId, units.get(line.itemId)).requestedQty;
    const requested = Prisma.Decimal.max(demand, Prisma.Decimal.min(fit.requestedQty, free));
    const shortage = Prisma.Decimal.max(line.requestedQty.minus(requested), ZERO);
    const fitted = fit.requiredQty !== null && requested.greaterThan(line.requestedQty);
    const row = { line, requested, shortage, freeQty: free, fitted, packageQty: fitted ? fit.packageQty : null, cartLoadQty: fit.cartLoadQty };
    if (requested.lte(0)) {
      skipped.push(row);
      continue;
    }
    used.set(key, (used.get(key) ?? ZERO).plus(requested));
    kept.push(row);
  }
  return { kept, skipped };
}

export class ReplenishmentCreator {
  private readonly releaser: MaterialIssueReleaser;

  constructor(documentState: DocumentStateService, pickingNotices: PickingHandoverNotifier) {
    this.releaser = new MaterialIssueReleaser(documentState, pickingNotices);
  }

  async write(tx: Prisma.TransactionClient, input: ReplenishmentCreateInput, numbers: ReplenishmentNumbers): Promise<ReplenishmentCreated> {
    const sources = sourceGroups(input.lines);
    const itemIds = [...new Set(input.lines.map((line) => line.itemId))];
    await lockPairs(tx, input.lines.map((line) => ({ warehouseId: line.sourceWarehouseId, itemId: line.itemId })));
    const [available, planned] = await Promise.all([
      availableQty(tx, sources, itemIds),
      plannedLines(tx, { warehouseIds: sources, itemIds }).then(sumPlanned),
    ]);
    const units = await requestUnits(tx, itemIds, input.issueWorkDate);
    const { kept, skipped } = planLines(await openLines(tx, input), available, planned, units);
    const deadlineOf = await requestDeadlines(tx, input, kept);

    const result: ReplenishmentCreated = { requests: [], skippedLines: skipped };
    for (const [index, sourceWarehouseId] of sources.entries()) {
      const rows = kept.filter((row) => row.line.sourceWarehouseId === sourceWarehouseId);
      if (rows.length === 0) continue;
      const requestId = await this.writeRequest(tx, input, sourceWarehouseId, rows, deadlineOf(rows), numbers.requestNos[index]);
      await this.releaser.release(tx, requestId, numbers.pickingNos[index], input.actorId, {
        now: input.now,
        worker: input.worker,
        ...(input.zaloNotBefore === undefined ? {} : { zaloNotBefore: input.zaloNotBefore }),
      });
      result.requests.push({ requestId, sourceWarehouseId, lines: rows });
    }
    return result;
  }

  private async writeRequest(
    tx: Prisma.TransactionClient,
    input: ReplenishmentCreateInput,
    sourceWarehouseId: bigint,
    rows: CappedLine[],
    deadline: ArrivalDeadline | null,
    requestNo: string,
  ): Promise<bigint> {
    const actor = input.actorId === null ? null : BigInt(input.actorId);
    const header = await tx.material_issue_request.create({
      data: {
        issue_request_no: requestNo,
        request_type_code: 'REPLENISHMENT',
        replenishment_origin_code: input.origin,
        replenishment_run_id: input.runId ?? null,
        source_warehouse_id: sourceWarehouseId,
        destination_location_id: input.destinationLocationId,
        issue_work_date: new Date(`${input.issueWorkDate}T00:00:00.000Z`),
        status_code: 'WAITING',
        requested_by: actor,
        requested_worker_id: input.worker?.workerId ?? null,
        remarks: input.remarks ?? null,
        required_at: deadline?.requiredAt ?? null,
        is_urgent: deadline?.urgent ?? false,
        demand_work_order_id: input.demandWorkOrderId ?? null,
        created_at: input.now,
        created_by: actor,
        updated_at: input.now,
        updated_by: actor,
      },
      select: { material_issue_request_id: true },
    });
    const id = header.material_issue_request_id;
    const created = await tx.material_issue_request_line.createManyAndReturn({
      data: rows.map(({ line, requested, shortage, fitted, packageQty, cartLoadQty }, index) => ({
        material_issue_request_id: id,
        line_no: index + 1,
        item_id: line.itemId,
        requested_qty: requested,
        shortage_qty: shortage,
        required_qty: fitted === true ? line.requestedQty : null,
        package_qty: packageQty ?? null,
        cart_load_qty: cartLoadQty ?? null,
        uom_id: line.uomId,
        created_by: actor,
      })),
      select: { material_issue_request_line_id: true, line_no: true },
    });
    const demands = created.flatMap((row) => [...new Set(rows[row.line_no - 1].line.demandWorkOrderIds ?? [])].map((work_order_id) => ({
      material_issue_request_line_id: row.material_issue_request_line_id, work_order_id,
    })));
    if (demands.length > 0) await tx.material_issue_request_line_demand.createMany({ data: demands });
    await recordRequestAudit(tx, { requestId: id, action: 'CREATED', actorId: input.actorId, worker: input.worker, detail: { reason: input.origin }, at: input.now });
    return id;
  }
}

/** W/O 부족분을 지금 모자란 양까지로 줄인 줄. */
async function openLines(tx: Prisma.TransactionClient, input: ReplenishmentCreateInput): Promise<ReplenishmentLine[]> {
  if (input.openDemand === undefined) return input.lines;
  const open = await input.openDemand(tx);
  return input.lines.map((line) => ({ ...line, demandQty: Prisma.Decimal.min(line.demandQty ?? ZERO, open.get(line.itemId) ?? ZERO) }));
}

/** 요청(출고 자재 창고) 한 장의 도착 기한 — 그 요청에 묶인 W/O 가운데 가장 이른 기한. W/O 없이 채우는 요청은 null 이다. */
async function requestDeadlines(
  tx: Prisma.TransactionClient,
  input: ReplenishmentCreateInput,
  kept: readonly CappedLine[],
): Promise<(rows: readonly CappedLine[]) => ArrivalDeadline | null> {
  const head = input.deadlineWorkOrderIds ?? (input.demandWorkOrderId == null ? null : [input.demandWorkOrderId]);
  const idsOf = (rows: readonly CappedLine[]) => head ?? rows.flatMap((row) => row.line.demandWorkOrderIds ?? []);
  const ids = idsOf(kept);
  if (ids.length === 0) return () => null;
  const { plant_id: plantId } = await tx.warehouse.findUniqueOrThrow({ where: { warehouse_id: input.productionWarehouseId }, select: { plant_id: true } });
  const deadlines = await workOrderDeadlines(tx, plantId, ids, input.now);
  return (rows) => earliestDeadline(idsOf(rows).flatMap((id) => deadlines.get(id) ?? []));
}
