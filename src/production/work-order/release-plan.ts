import { HttpStatus, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { issueWorkDate } from '../../core/calendar/issue-work-date';
import { staysInProcess } from '../../core/erp-warehouse/semi-in-process';
import { slotQtys } from '../../core/lot';
import { availableQty } from '../../core/material-issue/planned-stock';
import { PRODUCT_WAREHOUSE, plantInProcessLocationId, plantInProcessWarehouses } from '../../core/material-issue/production-warehouse';
import { resolveCandidates, usesProductionWarehouses } from '../../core/material-issue/source-warehouse';
import { NumberingService } from '../../core/numbering';
import { isLastOperation } from '../../core/work-order';
import { assertOrderNotCancelled } from '../../planning/production-order/cancelled-order-guard';
import { readItemDefaultLines } from '../../planning/production-plan/item-default-line';
import { localDate } from '../../planning/production-plan/plan-window';
import { pairKey } from '../../planning/production-plan/resource-assign';
import { PrismaService } from '../../prisma/prisma.service';
import { OPERATION_MATCH_SELECT, isSameOperation, sameOperationWhere } from '../../core/bom';
import { BOM_COMPONENT_SELECT, BomComponentRow, MaterialIssueLine, REWORK_TYPE, skipsMaterialIssue } from './material-issue';
import { MaterialUomConfirmation, ReleaseMaterials, releaseMaterials } from './release-materials';
import { keepsReworkSourceLot } from './rework-source-lot';

/** 배포가 읽는 W/O — 공장은 계획을 거쳐 «한 축»으로만 푼다(R-7). */
const RELEASE_SELECT = {
  order_qty: true,
  item_id: true,
  item: { select: { item_type_code: true } },
  uom_id: true,
  routing_operation_id: true,
  work_order_type_code: true,
  default_fg_location_id: true,
  responsible_worker_id: true,
  // 배포 자체는 라인을 안 쓴다 — 현장 단말의 권한 검사가 «라인의 공장»으로 판정하므로
  // 라인이 비었거나 다른 공장이면 배포 뒤 전부 거부된다(omf-all-around#36). 여기서 막는다.
  production_line_id: true,
  production_line: { select: { plant_id: true } },
  planned_start_at: true,
  routing_operation: {
    select: {
      standard_cycle_time_sec: true,
      standard_yield_rate: true,
      process_id: true,
      routing_id: true,
      operation_seq: true,
    },
  },
  production_plan: {
    select: {
      bom_id: true,
      bom: { select: { bom_version: true, base_qty: true } },
      production_order: { select: { production_order_id: true, plant_id: true, item_id: true, plant: { select: { timezone_code: true } } } },
      created_automatically: true,
    },
  },
} satisfies Prisma.work_orderSelect;

type ReleaseRow = Prisma.work_orderGetPayload<{ select: typeof RELEASE_SELECT }>;

/** `$transaction` 을 열기 전에 다 정해 두는 값들 — 트랜잭션 안은 쓰기만 한다. */
export interface ReleasePlan {
  row: ReleaseRow;
  /** 빈 W/O 라인을 품목 기본 라인으로 채웠다(`row` 에 든 값) — `commit` 이 점유 검사보다 먼저 적는다. */
  fillsLine: boolean;
  /** 공장·BOM 스냅샷의 단일 출처(R-7) — 400 을 먼저 걸러 non-null 로 좁혀 둔다. */
  plan: NonNullable<ReleaseRow['production_plan']>;
  /** 원래 LOT 을 쓰는 재작업 W/O — 생산 LOT 도 PQC 의뢰도 만들지 않는다. */
  keepsSourceLot: boolean;
  /** LOT 하나에 담는 수량. `keepsSourceLot` 이면 LOT 을 만들지 않아 null 이다. */
  lotSize: number | null;
  /**
   * 배포할 때 만들 LOT 마다의 수량. 보통은 비어 있다 — 생산 LOT 은 실적을 저장할 때 하나씩 만든다(사용자 결정 2026-12-29).
   * 추적 시스템 연동 W/O(실적이 LOT 하나를 찾아 담는다)와 재작업 W/O(실적 화면이 있는 LOT 에서 고른다)만 미리 만든다.
   */
  qtys: Prisma.Decimal[];
  businessDate: string;
  /** 공장 현지 오늘 — 품목 환산의 유효일이자 배포 때 넣은 환산의 시작일. */
  plantToday: string;
  components: BomComponentRow[];
  /** 재고 단위로 바꾼 자재 줄과 배포 확인에서 넣은 환산. */
  materials: ReleaseMaterials;
  /**
   * 이 W/O 의 생산품이 실적 때 재고로 잡힐 재공 위치(사용자 결정 2026-12-08) — 공장에 재공창고가 있는 마지막 공정 W/O 만.
   * 공정 반제품(마지막이 아닌 공정)은 재고를 잡지 않고(피처 016), 추적 시스템 연동 W/O 는 실적 때 제품 입고를 따로 전기한다.
   */
  inProcessLocationId: bigint | null;
  /** 담을 라인이 0건이면 뽑지 않는다 — 그때는 헤더도 만들지 않는다. */
  issueRequestNo: string | null;
  /** 생산 창고를 쓰는 공장(피처 003)이면 채운다. 비었으면 이 기능 전 경로 그대로다(FR-009a). */
  waiting: WaitingPlan | null;
}

/** 출발 창고별 대기 요청을 만드는 데 필요한 값 — 채번까지 트랜잭션 밖에서 끝낸다. */
export interface WaitingPlan {
  plantId: bigint;
  /** 생산창고 D(W/O 공장의 활성 생산창고). */
  warehouseIds: bigint[];
  /** 반제품·제품 자재가 나갈 수 있는 제품창고(활성 · 불량 아님 · 사용자 결정 2026-12-09). */
  productWarehouseIds: bigint[];
  /** 라인의 생산 현장. */
  /** 생산일(공장 현지 `planned_start_at` 날짜)의 직전 근무일. 만들 때 한 번 계산한다(FR-033). */
  issueWorkDate: string;
  /** 채울 날 — 생산일 D-2 근무일. 그날까지 생산 창고에 있어야 한다(사용자 결정 2026-12-09). */
  readyByDate: string;
  /** 채울 날이 공장 오늘보다 앞이다. */
  readyByPassed: boolean;
  /** 출고 작업일이 공장 오늘 이하 — 같은 트랜잭션에서 배포한다(FR-003). */
  releaseNow: boolean;
  /** 요청은 창고마다 한 장 — 고를 수 있는 창고 수(생산창고 + 제품창고)만큼 미리 받는다. 안 쓴 번호는 결번이다. */
  issueRequestNos: string[];
  /** 즉시 배포면 요청마다 피킹 지시 한 장 — 역시 그만큼. */
  pickingOrderNos: string[];
}

/**
 * §4-1 의 ②③④ — 검증·읽기·도출·채번. ⛔ 전부 `$transaction` **밖**이다.
 * 채번을 트랜잭션 안에서 부르면 한 요청이 커넥션을 둘 쥔다. 실패하면 번호가 결번으로
 * 남는데 허용한다 — 계약이 번호의 연속을 요구하지 않는다.
 */
export async function releasePlan(
  prisma: PrismaService,
  numbering: NumberingService,
  workOrderId: number,
  lotSize: number,
  uom: { confirmations: MaterialUomConfirmation[] | undefined; automatic: boolean },
): Promise<ReleasePlan> {
  const found = await prisma.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: RELEASE_SELECT,
  });
  if (found === null) throw new NotFoundException('없는 MES W/O 입니다.');

  const plan = found.production_plan;
  // R-6 이 계획 없는 발행을 막았으나 그 전에 생긴 행이 남아 있을 수 있어 400 으로 가른다.
  if (plan === null) {
    throw one(
      field('productionPlanId', ERROR_CODE.REQUIRED, '공장을 풀 계획이 없습니다(문의 040).'),
    );
  }

  // 재작업은 새로 만드는 것이 아니라 이미 만든 물건을 고치는 일이라 ERP W/O 가 취소돼도 받는다.
  if (found.work_order_type_code !== REWORK_TYPE) await assertOrderNotCancelled(prisma, plan.production_order.production_order_id);

  // 계획 확정 뒤에 품목 기본 라인을 연결했으면 W/O 라인이 비어 있다 — 배포가 채워 검사한다(사용자 결정 2026-12-21).
  const row = found.production_line_id === null ? await withItemDefaultLine(prisma, found, plan) : found;

  // ⛔ 이 검사와 `lineErrors` 를 바꾸면 `production-order-worklist.ts` 의 조각도 함께 고친다 — 갈리면 ERP W/O 목록에는 「배포 대기」로 보이는데 배포가 막힌다.
  // 추적 시스템 연동이 세운 계획의 W/O 는 라인 없이도 배포한다 — 현장 단말이 다루지 않는다(사용자 2026-11-12). 제품은 완제품 위치로 들어간다.
  const tracking = plan.created_automatically;
  const lineless = tracking && row.production_line_id === null;
  const locationMissing = row.default_fg_location_id === null && !(await staysInProcess(prisma, {
    plantId: plan.production_order.plant_id, itemTypeCode: row.item.item_type_code, createdAutomatically: plan.created_automatically,
  }));
  const locationErrors = locationMissing
    ? [field('defaultFgLocationId', ERROR_CODE.REQUIRED, '배포 전에 생산품 입고 위치를 지정해야 합니다.')]
    : [];
  const preconditionErrors = [...locationErrors, ...(lineless ? [] : lineErrors(row, plan))];
  if (preconditionErrors.length > 0) {
    throw new ContractException(HttpStatus.BAD_REQUEST, preconditionErrors);
  }

  // 채번보다 «앞»이다 — `lotSize ≤ 0` 이면 여기서 400 이 나고 번호를 안 뽑는다.
  const slots = slotQtys(row.order_qty, new Prisma.Decimal(lotSize));
  const keepsSourceLot = await keepsReworkSourceLot(prisma, BigInt(workOrderId));
  const qtys = !keepsSourceLot && (tracking || row.work_order_type_code === REWORK_TYPE) ? slots : [];
  const components = await bomComponents(prisma, row, plan.bom_id);
  const plantId = plan.production_order.plant_id;
  const plantToday = localDate(new Date(), plan.production_order.plant.timezone_code);
  // `:release` 본문에 날짜 칸이 없다 — 출고요청·피킹·W/O LOT 번호가 한 날짜(공장 오늘)를 쓴다.
  const businessDate = plantToday;
  // 채번보다 «앞»이다 — 단위 확인이 빠져 400 이 나면 번호를 안 뽑는다. 추적 시스템 W/O 는 라인(품목 기본 라인)이 있어도
  // 생산창고 출고요청·대기 계획을 만들지 않는다 — 자재는 추적 시스템 실적이 생산창고에서 BOM 대로 차감하고, 생산창고는
  // 배포 때 자재창고에 낸 요청이 채운다(사용자 결정 2026-12-21 D5). 만들면 이중 차감이다. 담을 줄이 없으니 환산이 없는 자재로 배포를 막지 않는다.
  const required = tracking
    ? { lines: [], entered: [] }
    : await releaseMaterials(prisma, { components, orderQty: row.order_qty, baseQty: plan.bom.base_qty, plantToday, ...uom });
  const materials = { ...required, lines: await exceptInProcessStock(prisma, plantId, required.lines) };
  const waiting =
    !tracking && components.length > 0 && row.production_line_id !== null && (await usesProductionWarehouses(prisma, plantId))
      ? await waitingPlan(prisma, numbering, { row, plantId, businessDate })
      : null;

  const inProcessLocationId =
    plan.created_automatically || keepsSourceLot || !(await isLastOperation(prisma, row.routing_operation)) ? null : await plantInProcessLocationId(prisma, plantId);

  return {
    row,
    fillsLine: found.production_line_id === null && row.production_line_id !== null,
    plan,
    keepsSourceLot,
    lotSize: keepsSourceLot ? null : lotSize,
    qtys,
    inProcessLocationId,
    businessDate,
    plantToday,
    components,
    materials,
    waiting,
    issueRequestNo:
      materials.lines.length === 0 || waiting !== null
        ? null
        : await numbering.next(
            'MATERIAL_ISSUE_REQUEST',
            plan.production_order.plant_id,
            businessDate,
          ),
  };
}

/** 오더 품목의 기본 라인(`item-default-line.ts`)을 W/O 라인으로 둔다. 연결은 같은 공장의 라인만 받는다. 없으면 그대로다. */
async function withItemDefaultLine(prisma: PrismaService, row: ReleaseRow, plan: NonNullable<ReleaseRow['production_plan']>): Promise<ReleaseRow> {
  const { plant_id: plantId, item_id: itemId } = plan.production_order;
  const lineId = (await readItemDefaultLines(prisma, [{ plantId, itemId }])).get(pairKey(plantId, itemId));
  return lineId === undefined ? row : { ...row, production_line_id: lineId, production_line: { plant_id: plantId } };
}

/**
 * 재공에 있는 만큼은 출고요청에 담지 않는다(사용자 결정 2026-12-08) — 재공의 반제품은 출고 없이 투입 스캔으로 바로 받는다.
 * 담으면 생산 창고에 재고가 없어 「재고 있는 생산 창고 없음」 부족으로 뜬다. 재공으로 덮이지 않는 나머지만 요청한다.
 * 재공 재고를 예약하지는 않는다 — 가용 수량처럼 다른 W/O 의 몫을 빼지 않은 그 순간의 양이다.
 */
async function exceptInProcessStock(prisma: PrismaService, plantId: bigint, lines: MaterialIssueLine[]): Promise<MaterialIssueLine[]> {
  const warehouseIds = lines.length === 0 ? [] : await plantInProcessWarehouses(prisma, plantId);
  if (warehouseIds.length === 0) return lines;
  const left = new Map<bigint, Prisma.Decimal>();
  for (const [key, qty] of await availableQty(prisma as unknown as Prisma.TransactionClient, warehouseIds, lines.map((line) => line.item_id))) {
    const itemId = BigInt(key.split(':')[1]);
    left.set(itemId, (left.get(itemId) ?? new Prisma.Decimal(0)).plus(qty));
  }
  return lines.flatMap((line) => {
    const covered = Prisma.Decimal.min(line.requested_qty, Prisma.Decimal.max(0, left.get(line.item_id) ?? 0));
    left.set(line.item_id, (left.get(line.item_id) ?? new Prisma.Decimal(0)).minus(covered));
    const rest = line.requested_qty.minus(covered);
    return rest.greaterThan(0) ? [{ ...line, requested_qty: rest }] : [];
  });
}

/**
 * 생산 창고 공장의 대기 요청 준비(피처 003 · research R-5·R-7). 빠진 기준정보(공장 생산창고)는
 * 모아 400 이다(FR-009) — 재고 부족은 배포를 막지 않는다. 창고 고르기는 재고에 기대므로 트랜잭션 안이다.
 */
async function waitingPlan(
  prisma: PrismaService,
  numbering: NumberingService,
  input: { row: ReleaseRow; plantId: bigint; businessDate: string },
): Promise<WaitingPlan> {
  const scope = await resolveCandidates(prisma, input.plantId);
  if (scope.errors !== undefined) throw new ContractException(HttpStatus.BAD_REQUEST, scope.errors);

  const timezone = input.row.production_plan?.production_order.plant.timezone_code ?? 'UTC';
  const plantToday = localDate(new Date(), timezone);
  // 계획 시작 시각이 없으면 생산일을 알 수 없다 — 오늘로 보아 바로 배포한다(지금 방식과 같은 결과).
  const productionDate =
    input.row.planned_start_at === null ? plantToday : localDate(input.row.planned_start_at, timezone);
  const days = await weeklyWorkingDays(prisma, input.plantId, plantToday);
  const workDate = issueWorkDate(productionDate, days);
  const readyByDate = issueWorkDate(productionDate, days, 2);
  const releaseNow = workDate <= plantToday;
  const products = await prisma.warehouse.findMany({
    where: { plant_id: input.plantId, warehouse_type_code: PRODUCT_WAREHOUSE, is_active: true, is_defect: false },
    select: { warehouse_id: true },
    orderBy: { warehouse_id: 'asc' },
  });
  const productWarehouseIds = products.map((row) => row.warehouse_id);
  const count = scope.warehouseIds.length + productWarehouseIds.length;
  return {
    ...scope,
    productWarehouseIds,
    plantId: input.plantId,
    issueWorkDate: workDate,
    readyByDate,
    readyByPassed: readyByDate < plantToday,
    releaseNow,
    issueRequestNos: await numbering.nextMany('MATERIAL_ISSUE_REQUEST', input.plantId, input.businessDate, count),
    pickingOrderNos: releaseNow
      ? await numbering.nextMany('PICKING_ORDER', input.plantId, input.businessDate, count)
      : [],
  };
}

/**
 * 배포 전 생산라인 검사(omf-all-around#36 · 사용자 2026-09-19). 배포·출고는 계획의 공장
 * 한 축으로 돌지만(R-7) 단말 권한 검사는 `work_order.production_line.plant_id` 로 판정한다.
 * 두 길이 갈리면 관리웹에서는 배포·출고까지 되고 현장 단말에서만 전부 막힌다 — 배포에서 막는다.
 * ⛔ 단말 권한 검사 쪽 기준은 바꾸지 않는다. 라인이 없는 배포 전 W/O 를 단말 목록이 어느 공장으로 보는지는
 *   `work-order-list-where.ts` 의 `workOrderPlantWhere` 다.
 */
function lineErrors(row: ReleaseRow, plan: NonNullable<ReleaseRow['production_plan']>) {
  if (row.production_line_id === null || row.production_line === null) {
    return [
      field('productionLineId', ERROR_CODE.REQUIRED, '배포 전에 생산라인을 지정해야 합니다.'),
    ];
  }
  if (row.production_line.plant_id !== plan.production_order.plant_id) {
    return [
      field(
        'productionLineId',
        ERROR_CODE.INVALID,
        '생산라인의 공장이 MES W/O 공장과 다릅니다.',
      ),
    ];
  }
  return [];
}

/**
 * 담을 BOM 라인 — **이 공정의 것만**이다. ⛔ `routing_operation_id IS NULL` 은 담지
 * 않는다(「공정 미지정 = 전 공정 공통」은 우리가 지어내는 뜻이다). 전건을 담으면 같은
 * 계획의 공정 W/O 여럿이 같은 자재를 겹쳐 요청한다. 「이 공정」은 Rev 와 상관없이 맞춘다(`isSameOperation`).
 */
export async function bomComponents(
  prisma: Pick<Prisma.TransactionClient, 'bom_component' | 'routing_operation'>,
  row: Pick<ReleaseRow, 'work_order_type_code' | 'routing_operation_id'>,
  bomId: bigint,
): Promise<BomComponentRow[]> {
  return (await bomComponentsMany(prisma, [{ ...row, bom_id: bomId }]))[0];
}

/** `bomComponents` 를 여러 W/O 에 한 번에 — 보낸 순서대로 W/O 마다의 구성품을 낸다. */
export async function bomComponentsMany(
  prisma: Pick<Prisma.TransactionClient, 'bom_component' | 'routing_operation'>,
  rows: readonly (Pick<ReleaseRow, 'work_order_type_code' | 'routing_operation_id'> & { bom_id: bigint })[],
): Promise<BomComponentRow[][]> {
  const issuing = rows.filter((row) => !skipsMaterialIssue(row.work_order_type_code));
  if (issuing.length === 0) return rows.map(() => []);
  const operations = await prisma.routing_operation.findMany({
    where: { routing_operation_id: { in: issuing.map((row) => row.routing_operation_id) } },
    select: { routing_operation_id: true, ...OPERATION_MATCH_SELECT },
  });
  const components = await prisma.bom_component.findMany({
    where: {
      bom_id: { in: issuing.map((row) => row.bom_id) },
      routing_operation: { is: { OR: operations.map(sameOperationWhere) } },
      // 소요량 0 인 구성품은 꺼낼 것이 없다 — ERP BOM 에 720행 있다. 담으면 출고요청 라인의
      // `requested_qty > 0` 에 걸리고, 전부 0 이면 라인 없는 헤더가 선다.
      required_qty: { gt: 0 },
    },
    select: { ...BOM_COMPONENT_SELECT, bom_id: true, routing_operation: { select: OPERATION_MATCH_SELECT } },
    orderBy: { sequence_no: 'asc' },
  });
  const operationOf = new Map(operations.map((operation) => [operation.routing_operation_id, operation]));
  return rows.map((row) => {
    const own = operationOf.get(row.routing_operation_id);
    if (own === undefined || skipsMaterialIssue(row.work_order_type_code)) return [];
    return components.filter((component) =>
      component.bom_id === row.bom_id && component.routing_operation !== null && isSameOperation(component.routing_operation, own));
  });
}

/**
 * R-27 — 확정 시점의 공정 설정. 계약 example 이 든 **두 키만** 굳힌다: NULL 이면 키를
 * 생략하고 둘 다 NULL 이면 `{}` 다. 더 넣지 않는다(계약이 적은 밖은 지어내는 것).
 */
export function operationSettings(operation: {
  standard_cycle_time_sec: Prisma.Decimal | null;
  standard_yield_rate: Prisma.Decimal | null;
}): Prisma.JsonObject {
  const cycle = operation.standard_cycle_time_sec;
  const yieldRate = operation.standard_yield_rate;
  return {
    ...(cycle === null ? {} : { standardCycleTimeSec: cycle.toNumber() }),
    ...(yieldRate === null ? {} : { standardYieldRate: yieldRate.toNumber() }),
  };
}
