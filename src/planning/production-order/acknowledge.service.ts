import { assertEquipmentOccupancy, lockEquipmentOccupancy } from '../../production/work-order/equipment-occupancy';
import { assertMoldOccupancy } from '../../production/work-order/mold-occupancy';
import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { refreshRequestDeadlines } from '../../core/material-issue/request-deadline-refresh';
import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `WorkOrderAdjustment` — required 둘. */
export interface WorkOrderAdjustment {
  workOrderId: number;
  versionNo: number;
  orderQty?: number;
  plannedStartAt?: string;
  plannedEndAt?: string;
}

/** 계약 `ProductionOrderAcknowledge` — required 하나(`decisionCode` enum 2값). */
export interface ProductionOrderAcknowledge {
  decisionCode: string;
  reason?: string;
  workOrderAdjustments?: WorkOrderAdjustment[];
}

const PROCEED = 'PROCEED';
const RELEASED_QTY_MESSAGE = '배포한 작업지시는 수량을 바꿀 수 없습니다. 편성을 수정한 뒤 다시 배포하세요.';
/** 값 목록이 어디에도 없다(코드 그룹 0건) — 서버가 상수로 짓고 판정에 쓰지 않는다(§2-3). */
const ACK_TYPE = 'PO_CHANGE';
const ACK_STATUS = 'ACKNOWLEDGED';
/** 계약 `ProductionConflictResponse.code` enum 5값 중 하나. */
const VERSION_CONFLICT = 'VERSION_CONFLICT';

/** 영향 W/O — 직접 칸이 없어 계획을 거쳐 모은다. `closed_at` 이 판정에 든다. */
export interface ImpactedWorkOrder {
  work_order_id: bigint;
  closed_at: Date | null;
  released_at: Date | null;
  order_qty: Prisma.Decimal;
  planned_start_at: Date | null;
  planned_end_at: Date | null;
}

/**
 * 본문 400 — 여섯은 계약 description(ⓐ 강행인데 조정을 실었다 ⓑ 이 ERP W/O 의 영향
 * MES W/O 가 아니다 ⓒ 같은 `workOrderId` 가 두 번 ⓓ 고칠 칸을 하나도 안 담았다 ⓔ 종료가 시작보다 앞선다 ⓕ 배포한 W/O 의 수량을 바꾼다)이고, 강행 사유는 컬럼
 * 주석 `production.production_order_acknowledgement.reason` 이 준다 — 「강행이면 필요하다 — 값에
 * 따라 갈리는 규칙이라 CHECK 가 아니라 서버가 건다」.
 * 마감 W/O 만 코드가 `STATE_LOCKED` 다 — 계약은 침묵하나 아래 `markMismatch` 의
 * 트리거 이유가 조정에도 그대로 걸린다. 선례 `material-issue-request.service.ts:155`.
 * 시각은 보낸 값과 저장된 값을 합쳐 본다 — 하나만 옮겨도 시작과 종료가 뒤집힐 수 있고, 그대로 넣으면 DB 제약이 500 을 낸다.
 */
export function acknowledgeBodyErrors(body: ProductionOrderAcknowledge, impacted: readonly ImpactedWorkOrder[]): ErrorItem[] {
  const errors: ErrorItem[] = [];
  const adjustments = body.workOrderAdjustments ?? [];
  if (body.decisionCode === PROCEED) {
    if (adjustments.length > 0) errors.push(field('workOrderAdjustments', ERROR_CODE.INVALID, '강행은 MES W/O 조정을 함께 보내지 않습니다.'));
    if ((body.reason ?? '').trim() === '') errors.push(field('reason', ERROR_CODE.REQUIRED, '강행이면 사유가 필요합니다.'));
  }
  const impactedOf = new Map(impacted.map((row) => [Number(row.work_order_id), row]));
  const seen = new Set<number>();
  for (const [index, adjustment] of adjustments.entries()) {
    const at = `workOrderAdjustments[${index}]`;
    const target = impactedOf.get(adjustment.workOrderId);
    if (target === undefined) errors.push(field(`${at}.workOrderId`, ERROR_CODE.INVALID, '이 ERP W/O 의 영향 MES W/O 가 아닙니다.'));
    else if (target.closed_at !== null) errors.push(field(`${at}.workOrderId`, ERROR_CODE.STATE_LOCKED, '마감된 MES W/O 입니다.'));
    if (seen.has(adjustment.workOrderId)) errors.push(field(`${at}.workOrderId`, ERROR_CODE.UNIQUE_VIOLATION, '같은 MES W/O 가 두 번 왔습니다.'));
    seen.add(adjustment.workOrderId);
    if (adjustment.orderQty === undefined && adjustment.plannedStartAt === undefined && adjustment.plannedEndAt === undefined) {
      errors.push(field(at, ERROR_CODE.REQUIRED, 'orderQty·plannedStartAt·plannedEndAt 중 하나는 있어야 합니다.'));
    }
    if (target !== undefined && changesReleasedQty(adjustment, target)) {
      errors.push(field(`${at}.orderQty`, ERROR_CODE.STATE_LOCKED, RELEASED_QTY_MESSAGE));
    }
    if (target !== undefined && plansBackwards(adjustment, target)) {
      errors.push(field(`${at}.plannedEndAt`, ERROR_CODE.INVALID, '계획 종료가 계획 시작보다 앞설 수 없습니다.'));
    }
  }
  return errors;
}

/**
 * 배포한 W/O 의 수량은 여기서 바꾸지 않는다(사용자 결정 2026-12-25) — 배포 때 만든 생산 LOT 과 자재 출고 요청이 옛 수량으로 서 있어 지시 수량만 갈린다.
 * 지금과 같은 수량은 바꾸는 것이 아니다. 마감 W/O 는 위에서 이미 막는다.
 */
function changesReleasedQty({ orderQty }: WorkOrderAdjustment, stored: ImpactedWorkOrder): boolean {
  return orderQty !== undefined && stored.closed_at === null && stored.released_at !== null && !stored.order_qty.equals(orderQty);
}

function plansBackwards({ plannedStartAt, plannedEndAt }: WorkOrderAdjustment, stored: ImpactedWorkOrder): boolean {
  if (plannedStartAt === undefined && plannedEndAt === undefined) return false;
  const start = plannedStartAt === undefined ? stored.planned_start_at : new Date(plannedStartAt);
  const end = plannedEndAt === undefined ? stored.planned_end_at : new Date(plannedEndAt);
  return start !== null && end !== null && end < start;
}

/**
 * `POST …:acknowledge` — 관리자의 판정 한 번 + MES W/O 조정이 **한 트랜잭션**이다(§5-5).
 * ⛔ `production_order.status_code`·`version_no` 를 옮기지 않는다 — ERP W/O 상태는 ERP 수신이 옮기고
 *    이 오퍼레이션은 판정만 적는다(`plan-api.md` 830행). If-Match 토큰이 그대로 산다.
 * ⛔ 취소 반영(MES W/O `:cancel`)은 이 본문에 없다 · ERP W/O 가 `CANCELLED` 여도 400 을 안 낸다.
 */
@Injectable()
export class AcknowledgeService {
  constructor(private readonly prisma: PrismaService) {}

  async acknowledge(productionOrderId: number, version: number, body: ProductionOrderAcknowledge, appUserId: number): Promise<void> {
    await this.prisma.$transaction((tx) => this.commit(tx, productionOrderId, version, body, appUserId));
  }

  private async commit(tx: Prisma.TransactionClient, orderId: number, version: number, body: ProductionOrderAcknowledge, appUserId: number): Promise<void> {
    await lockEquipmentOccupancy(tx, { productionOrderId: orderId });
    const [locked] = await tx.$queryRaw<{ version_no: number; last_change_received_at: Date | null }[]>(Prisma.sql`
      SELECT version_no, last_change_received_at FROM planning.production_order
       WHERE production_order_id = ${BigInt(orderId)} FOR UPDATE`);
    if (locked === undefined) throw new NotFoundException('없는 ERP W/O 입니다.');
    // 원인이 `user` 가 아니라 `erpSync` 다 — 계약이 「409 가 나면 「ERP 가 다시 보냈다」」로 못 박았다.
    assertUpdated(locked.version_no === version ? 1 : 0, 'erpSync', { code: VERSION_CONFLICT, currentVersion: String(locked.version_no) });
    // 확인할 변경이 없다 — `received_at` NOT NULL 에 넣을 값이 없고 「오늘」로 잡는 것은 조용한 도출이다.
    const receivedAt = locked.last_change_received_at;
    if (receivedAt === null) throw one(field('productionOrderId', ERROR_CODE.STATE_LOCKED, '확인할 변경이 없습니다.'));

    const impacted = await tx.work_order.findMany({
      where: { production_plan: { production_order_id: BigInt(orderId) } },
      select: { work_order_id: true, closed_at: true, released_at: true, order_qty: true, planned_start_at: true, planned_end_at: true },
    });
    // 400 검사가 전부 트랜잭션 «안»이다 — 영향 W/O 판정이 DB 를 읽는다.
    const errors = acknowledgeBodyErrors(body, impacted);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    const adjustments = body.workOrderAdjustments ?? [];
    for (const adjustment of adjustments) {
      const updated = await tx.work_order.updateMany({
        where: { work_order_id: BigInt(adjustment.workOrderId), version_no: adjustment.versionNo },
        data: {
          ...(adjustment.orderQty === undefined ? {} : { order_qty: adjustment.orderQty }),
          ...(adjustment.plannedStartAt === undefined ? {} : { planned_start_at: new Date(adjustment.plannedStartAt) }),
          ...(adjustment.plannedEndAt === undefined ? {} : { planned_end_at: new Date(adjustment.plannedEndAt) }),
          updated_by: BigInt(appUserId),
          version_no: { increment: 1 },
        },
      });
      // 토큰이 둘이라 원인이 갈린다 — 본문 `versionNo` 가 어긋난 것은 사용자 축이다.
      assertUpdated(updated.count, 'user', { code: VERSION_CONFLICT });
    }

    for (const adjustment of adjustments) {
      await assertEquipmentOccupancy(tx, adjustment.workOrderId);
      await assertMoldOccupancy(tx, adjustment.workOrderId);
    }
    await refreshRequestDeadlines(
      tx, adjustments.filter((adjustment) => adjustment.plannedStartAt !== undefined).map((adjustment) => BigInt(adjustment.workOrderId)), appUserId,
    );
    await this.markMismatch(tx, impacted, body.decisionCode, adjustments);
    await this.upsertAcknowledgement(tx, orderId, receivedAt, body, appUserId);
  }

  /**
   * 계약 `WorkOrder.poMismatch` — 「서버가 두 자리에서 세운다 — ⓐ 관리자가 「기존 유지(강행)」를
   * 고를 때 ⓑ 「변경 반영」을 골랐는데 그 W/O 를 workOrderAdjustments 로 조정하지 않았을 때」.
   * ⛔ 마감 W/O 는 대상에서 뺀다 — `trg_work_order_closed_immutable`(baseline `migration.sql:3009-3011`)
   *    이 마감 행의 **모든** UPDATE 를 예외로 던져, 마감 W/O 하나가 요청 전체를 500 으로 만든다.
   *    취소 W/O 는 그대로 둔다(트리거가 없고 계약이 침묵한다).
   */
  private async markMismatch(tx: Prisma.TransactionClient, impacted: readonly ImpactedWorkOrder[], decisionCode: string, adjustments: readonly WorkOrderAdjustment[]): Promise<void> {
    const adjusted = new Set(adjustments.map((adjustment) => adjustment.workOrderId));
    const targets = impacted
      .filter((row) => row.closed_at === null && (decisionCode === PROCEED || !adjusted.has(Number(row.work_order_id))))
      .map((row) => row.work_order_id);
    if (targets.length === 0) return;
    await tx.work_order.updateMany({ where: { work_order_id: { in: targets } }, data: { po_mismatch: true } });
  }

  /**
   * 확인 행은 **upsert** 다 — 수신기가 없어 채울 행 자체가 없다(§2-3). 수신기가 서고 «같은»
   * `acknowledgement_type_code` 를 쓰기로 정해지면 그때 UPDATE 로 바뀐다(R-9).
   * `upstream_version`·`integration_message_id`·`details` 는 수신기 몫이라 안 건드린다.
   */
  private async upsertAcknowledgement(tx: Prisma.TransactionClient, orderId: number, receivedAt: Date, body: ProductionOrderAcknowledge, appUserId: number): Promise<void> {
    const key = { production_order_id: BigInt(orderId), acknowledgement_type_code: ACK_TYPE, received_at: receivedAt };
    // `ck_production_order_ack_decision` 이 시각·사용자·판정 셋을 함께 요구한다.
    const decided = {
      status_code: ACK_STATUS,
      acknowledged_at: new Date(),
      acknowledged_by: BigInt(appUserId),
      acknowledge_decision_code: body.decisionCode,
      reason: body.reason ?? null,
    };
    await tx.production_order_acknowledgement.upsert({
      where: { production_order_id_acknowledgement_type_code_received_at: key },
      create: { ...key, ...decided },
      update: decided,
    });
  }
}
