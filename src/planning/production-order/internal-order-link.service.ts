import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { isAutoWorkOrderPlant } from '../../app/policy/plant-policy-text';
import { ConflictException, ContractException, ERROR_CODE, field } from '../../common/errors';
import { IF_WO_CLOSE, MES_LINK_SUFFIX, OutboxService, outboxMessageKey } from '../../core/outbox';
import { failedDayError } from '../../integration/erp/day/day-status';
import { PrismaService } from '../../prisma/prisma.service';
import { CONFIRMED_PLAN_QTY_SQL, DRAFT_PLAN_QTY_SQL } from '../production-plan/plan-quantity';
import { PRODUCTION_ORDER_AUDIT_TARGET } from '../plan-proposal/proposal-audit';
import { localDate } from '../production-plan/plan-window';
import { finishConsumptionBeforeLink, queueLinkedConsumption } from './link-consumption';
import { queueLinkedProducts } from './link-products';
import { scopeWhere, scopedPlantIds } from './production-order-scope';

function rejected(message: string): never {
  throw new ContractException(HttpStatus.BAD_REQUEST, [field('erpOrderNo', ERROR_CODE.INVALID, message)]);
}

export interface ErpLinkRequest {
  erpOrderNo: string;
  mesVersion?: number;
  erpVersion?: number;
  plannedQty?: number;
}

@Injectable()
export class InternalOrderLinkService {
  constructor(private readonly prisma: PrismaService, private readonly outbox: OutboxService) {}

  private async internalOrder(tx: Prisma.TransactionClient, id: number, actor: number) {
    const scope = await scopedPlantIds(tx, actor);
    const order = await tx.production_order.findFirst({
      where: { production_order_id: BigInt(id), is_mes_internal: true, ...scopeWhere(scope) },
    });
    if (!order) {
      throw new ContractException(HttpStatus.NOT_FOUND, [field('productionOrderId', ERROR_CODE.INVALID, '생산 오더를 찾을 수 없습니다.')]);
    }
    return order;
  }

  private async plannedQuantity(tx: Prisma.TransactionClient, id: bigint) {
    const [planned] = await tx.$queryRaw<{ qty: Prisma.Decimal }[]>`
      SELECT (${CONFIRMED_PLAN_QTY_SQL} + ${DRAFT_PLAN_QTY_SQL}) AS qty
      FROM planning.production_order o WHERE o.production_order_id = ${id}`;
    return planned.qty;
  }

  async candidateWhere(id: number, actor: number): Promise<Prisma.production_orderWhereInput> {
    const order = await this.internalOrder(this.prisma, id, actor);
    const plant = await this.prisma.plant.findUniqueOrThrow({
      where: { plant_id: order.plant_id }, select: { timezone_code: true },
    });
    if (order.erp_order_no !== null || order.status_code === 'CANCELLED' ||
        await isAutoWorkOrderPlant(this.prisma, order.plant_id, localDate(new Date(), plant.timezone_code))) {
      return { production_order_id: { in: [] } };
    }
    return {
      is_mes_internal: false, linked_internal_order_id: null,
      erp_order_no: { equals: this.prisma.production_order.fields.production_order_no },
      erp_operation_no: { not: null },
      AND: [{ erp_operation_no: { not: '' } }],
      status_code: { not: 'CANCELLED' },
      plant_id: order.plant_id, item_id: order.item_id, uom_id: order.uom_id,
      order_qty: { gte: await this.plannedQuantity(this.prisma, order.production_order_id) },
      production_plan: { none: {} }, child_production_orders: { none: {} },
    };
  }

  async review(id: number, actor: number) {
    const order = await this.internalOrder(this.prisma, id, actor);
    const lines = await this.prisma.$queryRaw<{ id: bigint; number: string; closedAt: Date; messageStatus: string | null; messageError: string | null; sentAt: Date | null }[]>`
      SELECT w.work_order_id AS id, w.work_order_no AS number, w.closed_at AS "closedAt",
        CASE WHEN bundle.error IS NULL THEN backfill.status_code ELSE 'FAILED' END AS "messageStatus",
        COALESCE(NULLIF(bundle.error, ''), backfill.last_error_message) AS "messageError",
        backfill.sent_at AS "sentAt"
      FROM production.work_order w
      JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
      JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
      LEFT JOIN integration.integration_message backfill
        ON backfill.message_key = ${IF_WO_CLOSE + ':'} || w.work_order_no || ${MES_LINK_SUFFIX}
      LEFT JOIN LATERAL (SELECT ${failedDayError(Prisma.sql`backfill.integration_message_id`)} AS error) bundle ON TRUE
      WHERE p.production_order_id = ${order.production_order_id}
        AND w.closed_at IS NOT NULL AND w.status_code = 'CLOSED'
        AND w.closed_at <= COALESCE(${order.erp_linked_at}::timestamptz, clock_timestamp())
        AND w.work_order_type_code IN ('NORMAL', 'EMERGENCY')
        AND NOT EXISTS (SELECT 1 FROM planning.routing_operation later
          WHERE later.routing_id = ro.routing_id AND later.operation_seq > ro.operation_seq AND later.mes_managed)
        AND EXISTS (SELECT 1 FROM integration.integration_message m
          WHERE m.message_key = ${IF_WO_CLOSE + ':'} || w.work_order_no)
      ORDER BY w.closed_at, w.work_order_id`;
    return { erpOrderNo: order.erp_order_no, receipts: lines.map((line) => ({
      workOrderId: Number(line.id), workOrderNo: line.number, closedAt: line.closedAt.toISOString(),
      status: line.messageStatus === null ? (order.status_code === 'CANCELLED' ? 'ON_HOLD' : 'AWAITING_APPROVAL') :
        line.messageStatus === 'DONE' ? (line.sentAt ? 'SENT' : 'NO_RESULTS') :
        line.messageStatus === 'FAILED' ? 'FAILED' :
        order.status_code === 'CANCELLED' && !line.sentAt ? 'ON_HOLD' : 'QUEUED',
      error: line.messageError,
    })) };
  }

  async connect(id: number, { erpOrderNo, mesVersion, erpVersion, plannedQty }: ErpLinkRequest, actor: number) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT production_order_id FROM planning.production_order
        WHERE production_order_no = ${erpOrderNo} FOR UPDATE`;
      await tx.$queryRaw`SELECT production_order_id FROM planning.production_order
        WHERE production_order_id = ${BigInt(id)} FOR UPDATE`;
      const order = await this.internalOrder(tx, id, actor);
      if (order.erp_order_no === erpOrderNo) return;
      if (order.erp_order_no !== null) rejected('이미 ERP W/O가 연결되어 있습니다.');
      if (order.status_code === 'CANCELLED') rejected('취소된 생산 오더는 연결할 수 없습니다.');
      const erp = await tx.production_order.findUnique({
        where: { production_order_no: erpOrderNo },
        include: { plant: { select: { timezone_code: true } }, _count: { select: { production_plan: true, child_production_orders: true } } },
      });
      if (!erp || erp.is_mes_internal || erp.erp_order_no !== erpOrderNo || !erp.erp_operation_no ||
          erp.status_code === 'CANCELLED' || erp.linked_internal_order_id !== null) {
        rejected('연결 가능한 ERP W/O가 아닙니다.');
      }
      if (erp.plant_id !== order.plant_id || erp.item_id !== order.item_id || erp.uom_id !== order.uom_id) {
        rejected('공장·품목·단위가 같은 ERP W/O를 선택하세요.');
      }
      if (erp._count.production_plan > 0 || erp._count.child_production_orders > 0) {
        rejected('이미 계획 또는 하위 오더가 있는 ERP W/O는 연결할 수 없습니다.');
      }
      if (await isAutoWorkOrderPlant(tx, erp.plant_id, localDate(new Date(), erp.plant.timezone_code))) {
        rejected('자동 작업지시 대상 ERP W/O는 기존 자동 처리 흐름을 사용합니다.');
      }
      const planned = await this.plannedQuantity(tx, order.production_order_id);
      if ((mesVersion !== undefined && mesVersion !== order.version_no) ||
          (erpVersion !== undefined && erpVersion !== erp.version_no) ||
          (plannedQty !== undefined && !planned.eq(plannedQty))) {
        throw new ConflictException('user', '생산 오더 또는 ERP W/O가 변경되었습니다. 새로 조회한 뒤 연결하세요.', { code: 'VERSION_CONFLICT' });
      }
      if (planned.gt(erp.order_qty)) rejected('ERP 수량이 이미 편성된 수량보다 작습니다.');
      const [time] = await tx.$queryRaw<{ linkedAt: Date }[]>`SELECT clock_timestamp() AS "linkedAt"`;
      await tx.production_order.update({
        where: { production_order_id: order.production_order_id },
        data: {
          erp_order_no: erpOrderNo, erp_operation_no: erp.erp_operation_no,
          erp_storage_location_code: erp.erp_storage_location_code, erp_rework_flag: erp.erp_rework_flag,
          erp_linked_at: time.linkedAt, order_qty: erp.order_qty, planned_start_date: erp.planned_start_date,
          updated_by: actor, updated_at: time.linkedAt, version_no: { increment: 1 },
        },
      });
      await finishConsumptionBeforeLink(tx, order.production_order_id);
      // 마감하지 않은 W/O 의 생산입고는 고르지 않아도 나간다. 마감한 W/O 는 보내기로 고를 때 넣는다(`queueReceipts`).
      const open = await tx.work_order.findMany({
        where: { production_plan: { production_order_id: order.production_order_id }, closed_at: null }, select: { work_order_id: true },
      });
      await queueLinkedProducts(tx, this.outbox, open.map((work) => work.work_order_id));
      await tx.production_order.update({
        where: { production_order_id: erp.production_order_id },
        data: { linked_internal_order_id: order.production_order_id, version_no: { increment: 1 } },
      });
      await tx.audit_event.create({
        data: {
          occurred_at: time.linkedAt, target_type_code: PRODUCTION_ORDER_AUDIT_TARGET,
          target_id: order.production_order_id, event_type_code: 'UPDATE', performed_by: BigInt(actor),
          before_value: { orderQty: order.order_qty.toString(), storageLocationCode: order.erp_storage_location_code,
            plannedStartDate: order.planned_start_date?.toISOString().slice(0, 10) ?? null },
          after_value: { eventCode: 'ERP_WORK_ORDER_LINKED', detail: { erpOrderNo, orderQty: erp.order_qty.toString(),
            storageLocationCode: erp.erp_storage_location_code,
            plannedStartDate: erp.planned_start_date?.toISOString().slice(0, 10) ?? null } },
        },
      });
    });
  }

  async queueReceipts(id: number, workOrderIds: number[], actor: number) {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.internalOrder(tx, id, actor);
      if (!order.erp_linked_at || order.status_code === 'CANCELLED') rejected('ERP W/O 연결 상태를 확인하세요.');
      const eligible = await tx.$queryRaw<{ id: bigint; number: string }[]>`
        SELECT w.work_order_id AS id, w.work_order_no AS number
        FROM production.work_order w
        JOIN planning.production_plan p ON p.production_plan_id = w.production_plan_id
        JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
        WHERE p.production_order_id = ${order.production_order_id}
          AND w.work_order_id IN (${Prisma.join(workOrderIds)})
          AND w.status_code = 'CLOSED' AND w.closed_at <= ${order.erp_linked_at}
          AND w.work_order_type_code IN ('NORMAL', 'EMERGENCY')
          AND EXISTS (SELECT 1 FROM integration.integration_message m WHERE m.message_key = ${IF_WO_CLOSE + ':'} || w.work_order_no)
          AND NOT EXISTS (SELECT 1 FROM planning.routing_operation later
            WHERE later.routing_id = ro.routing_id AND later.operation_seq > ro.operation_seq AND later.mes_managed)
        ORDER BY w.work_order_id FOR UPDATE OF w`;
      if (eligible.length !== workOrderIds.length) rejected('연결 전에 마감된 최종 공정 작업지시만 송신할 수 있습니다.');
      for (const work of eligible) {
        await this.outbox.enqueue(tx, {
          interfaceCode: IF_WO_CLOSE,
          messageKey: outboxMessageKey(IF_WO_CLOSE, work.number) + MES_LINK_SUFFIX,
          targetTypeCode: 'WORK_ORDER', targetId: work.id,
          payload: { mesLinkBackfill: true, confirmedBy: actor },
        });
      }
      await queueLinkedConsumption(tx, this.outbox, eligible.map((work) => work.id), actor);
      await queueLinkedProducts(tx, this.outbox, eligible.map((work) => work.id));
    });
  }
}
