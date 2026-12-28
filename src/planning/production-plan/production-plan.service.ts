import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../common/errors';
import { type WriteTransaction, assertCodeValues, filter, optional, optionalDate, toDateString } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { scopeWhere } from '../production-order/production-order-scope';
import { assertPlannableRouting } from '../routing/routing.service';
import { detachCancelledWorkOrders } from './detach-cancelled-work-orders';
import { assertOrderBom } from './master-choice';
import { assertWithinOrder, precheckWithinOrder } from './plan-quantity';
import { assertPlanShift } from './plan-shift';
import { planSlotOf, sameSlot, takeSequence } from './plan-slot';
import { ProductionPlanView, planViews } from './production-plan-view';

/** 조회 2 + CRUD 3(PR ①a·②) — `:confirm` 은 PR ③ 몫이다. */
export interface ProductionPlanListQuery {
  productionOrderId?: number;
  /** 계획의 공장(ERP W/O 의 공장) · 계획 라인 · 계획 교대 — 라인·교대별 계획판이 한 칸을 찾는다(사용자 2026-12-02). */
  plantId?: number;
  plannedLineId?: number;
  plannedShiftId?: number;
  statusCode?: string;
  planDateFrom?: string;
  planDateTo?: string;
  page?: number;
  size?: number;
}

/** 계약 `ProductionPlanSplitRef` — 러닝체인지 분할 원본. */
export interface ProductionPlanSplitRef {
  sourcePlanId?: number;
  reasonCode?: string;
}

/** 계약 `ProductionPlanCreate` — required 6. */
export interface ProductionPlanCreate {
  productionOrderId: number;
  planDate: string;
  plannedQty: number;
  uomId: number;
  bomId: number;
  routingId: number;
  plannedLineId?: number;
  /** 라인을 정하면 필수 — 그 공장의 사용 중 교대(사용자 2026-12-02). */
  plannedShiftId?: number;
  /** 같은 라인·계획일·교대 안에서 만드는 순서 — 비우면 맨 뒤(사용자 결정 2026-12-29). */
  lineSequenceNo?: number;
  /** 이 계획 앞의 준비(금형 교체 + 퍼징) 분 — 비우면 자동(사용자 결정 2026-12-29). */
  setupMinutes?: number | null;
  splitOfPlanId?: ProductionPlanSplitRef;
  remarks?: string;
  planDateSourceCode?: PlanDateSource;
}

/** 계획일을 시스템이 정했나(자동 분배·분할 순차 생성) 사람이 정했나 — 생략하면 사람이다. */
type PlanDateSource = 'SYSTEM' | 'USER';

/** 계약 `ProductionPlanUpdate` — required 0. 라인·교대·준비 시간·비고만 명시적 null = 해제. 라인을 비우면 교대도 비운다. */
export interface ProductionPlanUpdate {
  planDate?: string;
  plannedQty?: number;
  bomId?: number;
  routingId?: number;
  plannedLineId?: number | null;
  plannedShiftId?: number | null;
  /** 비우면 그대로 두고, 라인·계획일·교대가 바뀌면 새 자리의 맨 뒤로 간다. */
  lineSequenceNo?: number;
  /** 생략 = 유지, null = 자동으로 되돌림. */
  setupMinutes?: number | null;
  remarks?: string | null;
  planDateSourceCode?: PlanDateSource;
}

/** 태어나는 상태 · 확정 뒤 잠기는 상태. */
const DRAFT = 'DRAFT';
/** 채번 문서 유형 — `DEFAULT_PREFIX` 의 `PP`. */
const PRODUCTION_PLAN = 'PRODUCTION_PLAN';
/** `plan_no` 채번 재시도 상한(I-2 R-2 · `goods-receipt.service.ts` 선례). */
const NUMBER_RETRY = 3;
/** `ProductionConflictResponse.code`(required) — 이 파일 전용, `ERROR_CODE` 표에 더하지 않는다. */
const VERSION_CONFLICT = 'VERSION_CONFLICT';
const INVALID_STATE = 'INVALID_STATE';
const DUPLICATE_KEY = 'DUPLICATE_KEY';

/** 잠근 계획에서 판정에 쓰는 칸만. */
interface LockedPlan {
  status_code: string;
  version_no: number;
  production_order_id: bigint;
  planned_qty: Prisma.Decimal;
  plan_date: Date;
  planned_line_id: bigint | null;
  planned_shift_id: bigint | null;
  line_sequence_no: number | null;
}

@Injectable()
export class ProductionPlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
  ) {}

  /** 4축 AND — 모순 조합은 빈 목록이다(400 아니다 · I-12 §9-1 #14 선례). `scope` 는 사용자 데이터 범위의 공장(null = 제한 없음). */
  async list(query: ProductionPlanListQuery, scope: bigint[] | null): Promise<PagedResponse<ProductionPlanView>> {
    const page = pageRequest(query);
    const where: Prisma.production_planWhereInput = {
      // 데이터 범위와 공장 조건은 둘 다 ERP W/O 의 공장을 본다 — 겹쳐 쓰지 않게 AND 로 묶는다(범위 밖 공장을 주면 빈 목록).
      AND: [planScopeWhere(scope), query.plantId === undefined ? {} : { production_order: { plant_id: BigInt(query.plantId) } }],
      ...filter('production_order_id', query.productionOrderId),
      ...filter('planned_line_id', query.plannedLineId),
      ...filter('planned_shift_id', query.plannedShiftId),
      // `statusCode` 는 값 목록 검사를 하지 않는다(조회 전용 · ERP W/O 목록 선례).
      ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
      ...planDateWhere(query.planDateFrom, query.planDateTo),
    };

    const [rows, total] = await Promise.all([
      this.prisma.production_plan.findMany({
        where,
        orderBy: [{ plan_date: 'asc' }, { production_plan_id: 'asc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.production_plan.count({ where }),
    ]);
    return pagedResponse(await planViews(this.prisma, rows), total, page);
  }

  /** 없거나 범위 밖 공장 ERP W/O 의 계획이면 404 다(계약 선언) — 범위 밖 계획의 존재를 드러내지 않는다. */
  async detail(productionPlanId: number, scope: bigint[] | null): Promise<{ view: ProductionPlanView; versionNo: number }> {
    const row = await this.prisma.production_plan.findFirst({
      where: { production_plan_id: productionPlanId, ...planScopeWhere(scope) },
    });
    if (!row) throw new NotFoundException('없는 생산계획입니다.');
    return { view: (await planViews(this.prisma, [row]))[0], versionNo: row.version_no };
  }

  /** 단건 쓰기(수정·확정·삭제)가 멱등 처리보다 먼저 부른다 — 범위 밖이면 404. */
  async assertInScope(productionPlanId: number, scope: bigint[] | null): Promise<void> {
    if (scope === null) return;
    const found = await this.prisma.production_plan.count({ where: { production_plan_id: productionPlanId, ...planScopeWhere(scope) } });
    if (found === 0) throw new NotFoundException('없는 생산계획입니다.');
  }

  /**
   * POST — 201. 채번은 `$transaction` «밖»(I-24 §3-5 · §4-1). 오더 수량 초과 검사는 ERP W/O 행을
   * 잠근 트랜잭션 안에서 한다. ⛔ 원본 수량 조정은 없다.
   * 거부될 요청이 번호를 쓰지 않게 Routing·BOM·수량을 채번 «전»에 한 번 본다 — 수량은 잠금 없이 보고 트랜잭션이 다시 본다.
   * `scope` 를 주면 범위 밖 공장의 ERP W/O 는 없는 것과 같다(필드 오류). 안 주면 범위를 보지 않는다(`:auto-plan` — 호출자가 이미 봤다).
   * `createdAutomatically` 는 추적 시스템 연동이 사람 없이 세운 계획이다 — 계약 본문이 아니라 서버 호출만 싣는다.
   * `transact` 는 HTTP 등록이 멱등 기록과 묶으려고 준다. 서버가 부를 때는 자기 트랜잭션을 연다.
   */
  async create(
    body: ProductionPlanCreate,
    appUserId: number | undefined,
    scope?: bigint[] | null,
    options: { createdAutomatically?: boolean; transact?: WriteTransaction<ProductionPlanView> } = {},
  ): Promise<ProductionPlanView> {
    const transact = options.transact ?? ((work) => this.prisma.$transaction(work));
    await assertCodeValues(this.prisma, [
      {
        field: 'splitOfPlanId.reasonCode',
        value: body.splitOfPlanId?.reasonCode,
        groupCode: 'PRODUCTION_PLAN_SPLIT_REASON',
      },
    ]);
    if (body.plannedQty <= 0) {
      throw one(field('plannedQty', ERROR_CODE.INVALID, '0보다 커야 합니다.'));
    }
    // ⛔ 404 가 아니다(계약 미선언) — 없는 ERP W/O 는 필드 오류로 낸다.
    const order = await this.prisma.production_order.findFirst({
      where: { production_order_id: BigInt(body.productionOrderId), ...scopeWhere(scope ?? null) },
      select: { plant_id: true, item_id: true, is_mes_internal: true },
    });
    if (!order) {
      throw one(field('productionOrderId', ERROR_CODE.INVALID, '없는 ERP W/O 입니다.'));
    }
    const planShift = { lineId: idOf(body.plannedLineId) ?? null, shiftId: idOf(body.plannedShiftId) ?? null, routingId: BigInt(body.routingId) };
    await assertPlanShift(this.prisma, order.plant_id, planShift, true);
    await assertPlannableRouting(this.prisma, body.routingId, order.item_id, order.plant_id);
    await assertOrderBom(this.prisma, body.bomId, order);
    await precheckWithinOrder(this.prisma, BigInt(body.productionOrderId), new Prisma.Decimal(body.plannedQty), 'plannedQty');

    for (let attempt = 0; ; attempt += 1) {
      try {
        const planNo = await this.numbering.next(PRODUCTION_PLAN, order.plant_id, body.planDate);
        return await transact(async (tx) => {
          // 분할 원본 계획의 FK 검사가 그 행에 KEY SHARE 를 건다 — 수정·확정은 «계획 → ERP W/O» 순으로 잠그므로 여기서 먼저 잡아 순서를 맞춘다.
          if (body.splitOfPlanId?.sourcePlanId !== undefined) {
            await tx.$queryRaw`SELECT 1 FROM planning.production_plan WHERE production_plan_id = ${BigInt(body.splitOfPlanId.sourcePlanId)} FOR KEY SHARE`;
          }
          await assertWithinOrder(tx, BigInt(body.productionOrderId), new Prisma.Decimal(body.plannedQty), 'plannedQty');
          // ERP W/O 행 잠금 뒤에 칸을 잠근다 — `plan-slot.ts` 의 잠금 순서.
          const sequenceNo = await takeSequence(tx, planSlotOf({
            lineId: idOf(body.plannedLineId) ?? null, planDate: new Date(`${body.planDate}T00:00:00.000Z`), shiftId: idOf(body.plannedShiftId) ?? null,
          }), [], body.lineSequenceNo);
          const created = await tx.production_plan.create({
            data: {
              production_order_id: BigInt(body.productionOrderId),
              plan_no: planNo,
              plan_date: new Date(`${body.planDate}T00:00:00.000Z`),
              planned_qty: body.plannedQty,
              uom_id: BigInt(body.uomId),
              bom_id: BigInt(body.bomId),
              routing_id: BigInt(body.routingId),
              planned_line_id: idOf(body.plannedLineId),
              planned_shift_id: idOf(body.plannedShiftId),
              line_sequence_no: sequenceNo,
              setup_minutes: body.setupMinutes ?? null,
              status_code: DRAFT,
              ...optional('split_of_plan_id', idOf(body.splitOfPlanId?.sourcePlanId)),
              ...optional('split_reason_code', body.splitOfPlanId?.reasonCode),
              remarks: body.remarks ?? null,
              plan_date_source_code: body.planDateSourceCode ?? 'USER',
              created_automatically: options.createdAutomatically ?? false,
              created_by: appUserId ?? null,
              updated_by: appUserId ?? null,
            },
          });
          return (await planViews(tx, [created]))[0];
        });
      } catch (error) {
        if (!isDuplicatePlanNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) {
          throw new ConflictException('user', '계획번호를 매기지 못했습니다. 다시 시도해 주세요.', {
            code: DUPLICATE_KEY,
          });
        }
      }
    }
  }

  /** PUT — 200. 잠금 → 토큰 → 상태 순(I-12 R-6 과 같은 순서 · I-24 §4-2). */
  async update(
    productionPlanId: number,
    version: number,
    body: ProductionPlanUpdate,
    appUserId: number | undefined,
  ): Promise<ProductionPlanView> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockPlan(tx, productionPlanId);
      assertPlanVersion(locked, version);
      if (locked.status_code !== DRAFT) {
        throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '확정된 계획은 고칠 수 없습니다.'));
      }
      // 계약 `ProductionPlanUpdate.plannedQty` 에 `minimum` 이 없어 ajv 가 못 막는다 — 그냥
      // 흘리면 DB CHECK 위반이 500 으로 나간다(POST 와 같은 그물 · 리뷰 #276 Major).
      if (body.plannedQty !== undefined && body.plannedQty <= 0) {
        throw one(field('plannedQty', ERROR_CODE.INVALID, '0보다 커야 합니다.'));
      }
      // 수량을 «늘릴 때만» 본다 — 오더 수량이 ERP 변경으로 줄어 이미 넘은 계획도 날짜·라인을 고치고 수량을 줄일 수 있다(아직 넘으면 확정이 막는다).
      if (body.plannedQty !== undefined) {
        const delta = new Prisma.Decimal(body.plannedQty).minus(locked.planned_qty);
        if (delta.gt(0)) await assertWithinOrder(tx, locked.production_order_id, delta, 'plannedQty');
      }
      // Routing 을 «바꿀 때만» 본다 — 계획 뒤에 Rev 가 폐기돼도 수량·날짜는 고칠 수 있고, 확정이 막는다.
      // BOM 은 «보낼 때» 본다 — 보낸 값은 지금 기본 BOM 이어야 하고, 안 보내면 저장값을 두고 확정이 본다.
      let routingChanged = false;
      if (body.routingId !== undefined || body.bomId !== undefined) {
        const current = await tx.production_plan.findUniqueOrThrow({
          where: { production_plan_id: BigInt(productionPlanId) },
          select: { routing_id: true, production_order: { select: { item_id: true, plant_id: true, is_mes_internal: true } } },
        });
        // 전체 본문을 싣는 호출자가 같은 값을 다시 보내도 «바꾼» 것이 아니다.
        if (body.routingId !== undefined && current.routing_id !== BigInt(body.routingId)) {
          routingChanged = true;
          await assertPlannableRouting(tx, body.routingId, current.production_order.item_id, current.production_order.plant_id);
        }
        if (body.bomId !== undefined) await assertOrderBom(tx, body.bomId, current.production_order);
      }
      // 교대(사용자 2026-12-02) — 라인을 비우면 교대도 비운다. 라인·교대를 «바꿀 때만» 본다(같은 값을 다시 보내는 것은 바꾼 것이 아니다).
      // Routing 을 바꾸면 공정 유형이 바뀔 수 있어 교대도 다시 본다(사용자 결정 2026-12-16).
      const lineId = body.plannedLineId === undefined ? locked.planned_line_id : idOf(body.plannedLineId) ?? null;
      const shiftId = body.plannedShiftId !== undefined ? idOf(body.plannedShiftId) ?? null : lineId === null ? null : locked.planned_shift_id;
      const shiftChanged = shiftId !== locked.planned_shift_id;
      if (shiftChanged || routingChanged || lineId !== locked.planned_line_id) {
        const { plant_id: plantId } = await tx.production_order.findUniqueOrThrow({
          where: { production_order_id: locked.production_order_id }, select: { plant_id: true },
        });
        const routingId = body.routingId !== undefined
          ? BigInt(body.routingId)
          : (await tx.production_plan.findUniqueOrThrow({ where: { production_plan_id: BigInt(productionPlanId) }, select: { routing_id: true } })).routing_id;
        await assertPlanShift(tx, plantId, { lineId, shiftId, routingId }, shiftChanged || routingChanged);
      }
      // 출처는 날짜를 바꿀 때만 바뀐다 — 전체 본문을 싣는 호출자가 같은 날짜를 다시 보내도 바꾼 것이 아니다.
      const dateChanged = body.planDate !== undefined && body.planDate !== toDateString(locked.plan_date);
      // 칸(라인·날·교대)을 옮기면 옛 칸의 번호는 뜻이 없다 — 새 칸에서 번호를 다시 받는다.
      const slot = planSlotOf({ lineId, planDate: dateChanged ? new Date(`${body.planDate as string}T00:00:00.000Z`) : locked.plan_date, shiftId });
      const oldSlot = planSlotOf({ lineId: locked.planned_line_id, planDate: locked.plan_date, shiftId: locked.planned_shift_id });
      const sequenceNo = sameSlot(slot, oldSlot) && body.lineSequenceNo === undefined
        ? locked.line_sequence_no
        : await takeSequence(tx, slot, [BigInt(productionPlanId)], body.lineSequenceNo);
      const updated = await tx.production_plan.update({
        where: { production_plan_id: BigInt(productionPlanId) },
        data: {
          ...optionalDate('plan_date', body.planDate),
          ...optional('planned_qty', body.plannedQty),
          ...optional('bom_id', idOf(body.bomId)),
          ...optional('routing_id', idOf(body.routingId)),
          ...optional('planned_line_id', idOf(body.plannedLineId)),
          ...(shiftChanged ? { planned_shift_id: shiftId } : {}),
          line_sequence_no: sequenceNo,
          ...optional('setup_minutes', body.setupMinutes),
          ...optional('remarks', body.remarks),
          ...(dateChanged ? { plan_date_source_code: body.planDateSourceCode ?? 'USER' } : {}),
          updated_by: appUserId ?? null,
          version_no: { increment: 1 },
        },
      });
      return (await planViews(tx, [updated]))[0];
    });
  }

  /**
   * DELETE — 204 물리 삭제(계약 x-internal-note — 확정 전 계획은 초안이다). R-8(§0):
   * 자식 분할 계획이 있어도 `SUCCESSOR_EXISTS` 가 아니라 409 `INVALID_STATE` 다 —
   * `ProductionConflictResponse.code` enum 에 그 값이 없다.
   */
  async remove(productionPlanId: number, version: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockPlan(tx, productionPlanId);
      assertPlanVersion(locked, version);
      if (locked.status_code !== DRAFT) {
        throw new ConflictException('user', '확정된 계획은 지울 수 없습니다.', { code: INVALID_STATE });
      }
      // A11 자기 FK 를 손으로 먼저 본다 — 그대로 지우면 P2003 이 400 으로 새는데
      // 계약 DELETE 에 400 이 없다(§4-3).
      const children = await tx.production_plan.count({
        where: { split_of_plan_id: BigInt(productionPlanId) },
      });
      if (children > 0) {
        throw new ConflictException('user', '분할 계획이 매달려 있습니다.', { code: INVALID_STATE });
      }
      await detachCancelledWorkOrders(tx, [BigInt(productionPlanId)]);
      await tx.production_plan.delete({ where: { production_plan_id: BigInt(productionPlanId) } });
    });
  }
}

/** 계획 별칭 없이 — 범위는 계획의 ERP W/O 공장으로 본다. */
export function planScopeWhere(scope: bigint[] | null): Prisma.production_planWhereInput {
  return scope === null ? {} : { production_order: { plant_id: { in: scope } } };
}

/** ⛔ `SELECT … FOR UPDATE` — 읽고 판정하고 쓰는 사이 재확정이 끼는 것을 막는다. */
export async function lockPlan(tx: Prisma.TransactionClient, productionPlanId: number): Promise<LockedPlan> {
  const rows = await tx.$queryRaw<LockedPlan[]>`
    SELECT status_code, version_no, production_order_id, planned_qty, plan_date, planned_line_id, planned_shift_id, line_sequence_no
      FROM planning.production_plan
     WHERE production_plan_id = ${BigInt(productionPlanId)}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 생산계획입니다.');
  return rows[0];
}

export function assertPlanVersion(locked: LockedPlan, version: number): void {
  if (locked.version_no !== version) {
    assertUpdated(0, 'user', { code: VERSION_CONFLICT });
  }
}

function isDuplicatePlanNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.includes('plan_no');
}

const idOf = (value: number | null | undefined): bigint | null | undefined =>
  value === undefined || value === null ? (value as null | undefined) : BigInt(value);

/** `plan_date` 는 `@db.Date` 다 — 타임존 캐스팅 없이 그대로 비교한다(CLAUDE.md · ASN 선례). */
function planDateWhere(from?: string, to?: string): Prisma.production_planWhereInput {
  if (from === undefined && to === undefined) return {};
  return {
    plan_date: {
      ...(from === undefined ? {} : { gte: new Date(`${from}T00:00:00.000Z`) }),
      ...(to === undefined ? {} : { lte: new Date(`${to}T00:00:00.000Z`) }),
    },
  };
}
