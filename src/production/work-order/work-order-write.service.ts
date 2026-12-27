import { assertEquipmentOccupancy, lockEquipmentOccupancy } from './equipment-occupancy';
import { assertMoldOccupancy } from './mold-occupancy';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { optional } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { NumberingService } from '../../core/numbering';
import { WORK_ORDER_DEFAULT_PRIORITY, WORK_ORDER_DEFAULT_TYPE, WORK_ORDER_INITIAL_STATUS } from '../../core/work-order';
import { PrismaService } from '../../prisma/prisma.service';
import { assertLocationsAllowed, assertLineAssignmentAllowed } from './work-order-location-check';
import { siteToday } from '../../planning/routing/routing.service';

/** 계약 `WorkOrderCreate` 11칸 — required 넷. */
export interface WorkOrderCreate {
  productionPlanId?: number | null;
  routingOperationId: number;
  itemId: number;
  orderQty: number;
  uomId: number;
  workOrderTypeCode?: string;
  priorityNo?: number;
  plannedStartAt?: string;
  plannedEndAt?: string;
  dueDate?: string;
  remarks?: string;
}

/** 계약 `WorkOrderUpdate` 13칸 — 여덟이 nullable(명시적 null = 해제)이고 다섯은 생략=유지만. */
export interface WorkOrderUpdate {
  orderQty?: number;
  priorityNo?: number;
  plannedStartAt?: string | null;
  plannedEndAt?: string | null;
  plannedEquipmentId?: number | null;
  plannedMoldId?: number | null;
  plannedShiftId?: number | null;
  productionLineId?: number | null;
  responsibleWorkerId?: number | null;
  defaultFgLocationId?: number | null;
  defaultScrapLocationId?: number | null;
  remarks?: string | null;
}

/** 채번 문서 유형 — `DEFAULT_PREFIX` 의 `WO`. */
const WORK_ORDER = 'WORK_ORDER';
/** If-Match 어긋남의 계약 `code`(`ProductionConflictResponse.code` required). */
export const VERSION_CONFLICT = 'VERSION_CONFLICT';

/** 잠근 W/O 에서 판정에 쓰는 칸만. */
export interface LockedWorkOrder {
  status_code: string;
  released_at: Date | null;
  version_no: number;
  order_qty: Prisma.Decimal;
  planned_start_at: Date | null;
  planned_end_at: Date | null;
}

/**
 * ⛔ `SELECT … FOR UPDATE` 로 잠근다 — 읽고 판정하고 쓰는 사이에 다른 요청이 같은 행을
 * 옮기면 전이 판정이 옛 상태를 본다(`document-cancel.service.ts` 선례).
 */
export async function lockWorkOrder(
  tx: Prisma.TransactionClient,
  workOrderId: number,
): Promise<LockedWorkOrder> {
  const rows = await tx.$queryRaw<LockedWorkOrder[]>`
    SELECT status_code, released_at, version_no, order_qty, planned_start_at, planned_end_at
      FROM production.work_order
     WHERE work_order_id = ${BigInt(workOrderId)}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 MES W/O 입니다.');
  return rows[0];
}

/** If-Match 가 없으면(선택 자리) 대조를 건너뛴다 — 큐에 쌓인 요청은 토큰을 싣지 않는다(C-9). */
export function assertVersion(locked: LockedWorkOrder, version: number | undefined): void {
  if (version !== undefined && locked.version_no !== version) {
    assertUpdated(0, 'user', { code: VERSION_CONFLICT });
  }
}

/**
 * ⛔ `work_order_order_qty_check`(`order_qty > 0`)·`ck_work_order_plan_dates`
 * (`planned_end_at >= planned_start_at`) 를 손으로 먼저 본다 — CHECK 위반은
 * `PrismaClientUnknownRequestError` 라 공용 그물에 안 걸린다(`prisma-error.ts:23`).
 */
function assertWorkOrderWindow(
  orderQty: number,
  plannedStartAt: Date | null,
  plannedEndAt: Date | null,
): void {
  if (orderQty <= 0) {
    throw one(field('orderQty', ERROR_CODE.INVALID, '0보다 커야 합니다.'));
  }
  if (plannedStartAt !== null && plannedEndAt !== null && plannedEndAt < plannedStartAt) {
    throw one(
      field('plannedEndAt', ERROR_CODE.INVALID, '시작보다 앞설 수 없습니다.'),
    );
  }
}

/**
 * W/O 발행·수정. 전이 다섯은 `work-order-transition.service.ts` 가 진다 — 이쪽은
 * 상태를 옮기지 않는다(계약이 `PUT` 본문에 `statusCode` 칸을 두지 않은 것이 그 뜻이다).
 */
@Injectable()
export class WorkOrderWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
  ) {}

  /**
   * ⛔ 계획을 비운 긴급 발행은 **아직 열지 않는다** — 내부 ERP W/O(`production_order`)의 `plant_id`·
   * `business_unit_id`(둘 다 NOT NULL)를 풀 값이 요청에도 물리에도 없다. 「공장이
   * 하나뿐이면 그것」은 조용한 도출이라 거부한다(I-6 R-6 · 문의 040).
   */
  async create<T>(
    body: WorkOrderCreate, appUserId: number | undefined,
    /** 번호를 뽑은 뒤 트랜잭션을 연다 — 넘겨받은 쓰기가 만든 W/O id 를 돌려준다. */
    transact: (write: (tx: Prisma.TransactionClient) => Promise<number>) => Promise<T>,
  ): Promise<T> {
    if (body.productionPlanId === undefined || body.productionPlanId === null) {
      throw one(
        field(
          'productionPlanId',
          ERROR_CODE.REQUIRED,
          '긴급 발행 경로는 공장 컨텍스트 확정(문의 040) 뒤 연다.',
        ),
      );
    }
    const productionPlanId = BigInt(body.productionPlanId);
    const plannedStartAt = at(body.plannedStartAt) ?? null;
    const plannedEndAt = at(body.plannedEndAt) ?? null;
    assertWorkOrderWindow(body.orderQty, plannedStartAt, plannedEndAt);
    const operation = await this.prisma.routing_operation.findUnique({
      where: { routing_operation_id: BigInt(body.routingOperationId) },
      select: { mes_managed: true },
    });
    // 없는 공정은 아래 FK 그물이 잡는다. 번호를 뽑기 전에 막아 결번을 남기지 않는다.
    if (operation !== null && !operation.mes_managed) {
      throw one(field('routingOperationId', ERROR_CODE.INVALID, 'MES 관리를 끈 공정에는 W/O 를 만들 수 없습니다.'));
    }

    // ⛔ `$transaction` «밖»이다 — 안에서 부르면 커넥션을 둘 쥔다(`numbering.service.ts:51-53`).
    //    없는 계획·품목은 FK 그물이 400 으로 잡고 그때 번호 하나가 결번으로 남는다(I-2 R-2).
    // 공장 축은 R-7 이 열려 있으나 규칙 0건이라 비운다 — 등재될 때 채운다.
    const workOrderNo = await this.numbering.next(WORK_ORDER, null, siteToday());
    return transact(async (tx) => Number((await tx.work_order.create({
      data: {
        work_order_no: workOrderNo,
        production_plan_id: productionPlanId,
        routing_operation_id: BigInt(body.routingOperationId),
        item_id: BigInt(body.itemId),
        order_qty: body.orderQty,
        uom_id: BigInt(body.uomId),
        // ⛔ `@default` 에 기대지 않고 값을 «명시»한다 — 정적 기본값은 `prisma generate` 를
        //    다시 돌려야 반영돼, 스키마만 고친 환경에서 옛 값이 조용히 들어간다.
        work_order_type_code: body.workOrderTypeCode ?? WORK_ORDER_DEFAULT_TYPE,
        priority_no: body.priorityNo ?? WORK_ORDER_DEFAULT_PRIORITY,
        planned_start_at: plannedStartAt,
        planned_end_at: plannedEndAt,
        status_code: WORK_ORDER_INITIAL_STATUS,
        remarks: body.remarks ?? null,
        created_by: appUserId ?? null,
        updated_by: appUserId ?? null,
        // ⚠ `dueDate` 는 «버린다» — 계약이 그 값을 서버가 함께 만드는 내부 ERP W/O 의 칸에
        //   싣는다고 적었는데(040 보류) 계획을 받은 경로에는 담을 칸이 없다(「알려둘 것」).
      },
      select: { work_order_id: true },
    })).work_order_id));
  }

  /**
   * 계약 ⌜배포 전에만 고친다⌝ — 자물쇠는 `released_at IS NULL` 이다. 상태 문자열로 가르지
   * 않는다: 목록 질의 셋이 같은 축을 쓰고(⌜상태 코드 문자열을 몰라도 판정된다⌝), 값을
   * 나열하면 `CONFIRMED` 를 지나지 않는 전이표와 이중으로 얽힌다(§7-2).
   */
  async update(
    workOrderId: number,
    version: number,
    body: WorkOrderUpdate,
    appUserId: number | undefined,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockEquipmentOccupancy(tx, { workOrderId });
      const locked = await lockWorkOrder(tx, workOrderId);
      assertVersion(locked, version);
      if (locked.released_at !== null) {
        throw one(
          field('statusCode', ERROR_CODE.STATE_LOCKED, '배포된 MES W/O 는 고칠 수 없습니다.'),
        );
      }
      // 한 칸만 와도 잠긴 행의 짝과 대조한다 — `plannedEndAt` 만 고치면 저장된
      // `planned_start_at` 과, 반대도 마찬가지로 검사해야 CHECK 를 앞질러 잡는다.
      assertWorkOrderWindow(
        body.orderQty ?? Number(locked.order_qty),
        body.plannedStartAt !== undefined ? at(body.plannedStartAt) ?? null : locked.planned_start_at,
        body.plannedEndAt !== undefined ? at(body.plannedEndAt) ?? null : locked.planned_end_at,
      );

      await assertLineAssignmentAllowed(tx, workOrderId, body.productionLineId);
      await assertLocationsAllowed(tx, workOrderId, body);

      await tx.work_order.update({
        where: { work_order_id: BigInt(workOrderId) },
        data: {
          ...workOrderUpdateData(body),
          updated_by: appUserId ?? null,
          version_no: { increment: 1 },
        },
      });
      await assertEquipmentOccupancy(tx, workOrderId);
      await assertMoldOccupancy(tx, workOrderId);
    });
  }
}

/**
 * `undefined`(본문에 없었다) 와 `null`(비우라고 보냈다) 를 가른다 — 계약이 여덟 칸에
 * ⌜명시적 null = 해제 · 필드 생략 = 기존 값 유지⌝ 를 적었다. 순수 함수라 목 없이 검사한다.
 */
export function workOrderUpdateData(body: WorkOrderUpdate): Record<string, unknown> {
  return {
    ...optional('order_qty', body.orderQty),
    ...optional('priority_no', body.priorityNo),
    ...optional('planned_start_at', at(body.plannedStartAt)),
    ...optional('planned_end_at', at(body.plannedEndAt)),
    ...optional('planned_equipment_id', id(body.plannedEquipmentId)),
    ...optional('planned_mold_id', id(body.plannedMoldId)),
    ...optional('planned_shift_id', id(body.plannedShiftId)),
    ...optional('production_line_id', id(body.productionLineId)),
    ...optional('responsible_worker_id', id(body.responsibleWorkerId)),
    ...optional('default_fg_location_id', id(body.defaultFgLocationId)),
    ...optional('remarks', body.remarks),
  };
}

const id = (value: number | null | undefined): bigint | null | undefined =>
  value === undefined || value === null ? (value as null | undefined) : BigInt(value);
const at = (value: string | null | undefined): Date | null | undefined =>
  value === undefined || value === null ? (value as null | undefined) : new Date(value);
