import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { usableWhere } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import { readReworkScope } from './rework-work-order.service';

/** 계약 `ReworkWorkOrderSummary.blockedCode` — 발행이 거절하는 순서와 같다. */
type BlockedCode = 'NO_REWORK_DECISION' | 'FULLY_ISSUED' | 'NOT_FROM_WORK_ORDER' | 'NO_USABLE_OPERATION';

/** 계약 `ReworkWorkOrderSummary`. */
export interface ReworkWorkOrderSummaryView {
  decidedQty: number;
  issuedQty: number;
  remainingQty: number;
  uomId: number;
  blockedCode: BlockedCode | null;
  operations: {
    routingOperationId: number;
    operationSeq: number;
    operationName: string;
    nameKo: string | null;
    nameVi: string | null;
    routingCode: string;
    routingVersion: number;
    isDefault: boolean;
  }[];
  workOrders: { workOrderId: number; workOrderNo: string; statusCode: string; orderQty: number; createdAt: string }[];
}

const OPERATION_SELECT = {
  routing_operation_id: true,
  operation_seq: true,
  process_id: true,
  operation_name: true,
  name_ko: true,
  name_vi: true,
  routing: { select: { routing_code: true, routing_version: true } },
} satisfies Prisma.routing_operationSelect;

type OperationRow = Prisma.routing_operationGetPayload<{ select: typeof OPERATION_SELECT }>;

/** `GET /quality/nonconformances/{id}/rework-work-orders` — 재작업 W/O 를 발행하기 전에 화면이 보는 정보(사용자 승인 2026-12-26). */
export async function reworkWorkOrderSummary(
  prisma: PrismaService,
  nonconformanceId: number,
): Promise<{ view: ReworkWorkOrderSummaryView; versionNo: number }> {
  const id = BigInt(nonconformanceId);
  // 판 번호를 수량보다 먼저 읽는다 — 그 사이 남이 발행하면 이 토큰이 낡아 발행이 409 로 막힌다.
  const nonconformance = await prisma.nonconformance.findUnique({
    where: { nonconformance_id: id },
    select: {
      version_no: true,
      work_order_nonconformance_work_order_idTowork_order: { select: { routing_operation: { select: OPERATION_SELECT } } },
    },
  });
  if (nonconformance === null) throw new NotFoundException('부적합을 찾을 수 없습니다.');

  const scope = await readReworkScope(prisma, id);
  const [operations, workOrders] = await Promise.all([
    prisma.routing_operation.findMany({
      where: { routing: { item_id: scope.itemId, ...usableWhere() }, ...MES_MANAGED_OPERATION },
      orderBy: [
        { routing: { is_default: 'desc' } }, { routing: { routing_code: 'asc' } }, { routing: { routing_version: 'desc' } },
        { operation_seq: 'asc' },
      ],
      select: OPERATION_SELECT,
    }),
    prisma.work_order.findMany({
      where: { rework_source_nonconformance_id: id },
      orderBy: { work_order_id: 'asc' },
      select: { work_order_id: true, work_order_no: true, status_code: true, order_qty: true, created_at: true },
    }),
  ]);

  const remainingQty = scope.decidedQty.minus(scope.issuedQty);
  const source = nonconformance.work_order_nonconformance_work_order_idTowork_order?.routing_operation;
  const defaultId = source === undefined ? undefined : defaultOperation(operations, source)?.routing_operation_id;

  return {
    view: {
      decidedQty: scope.decidedQty.toNumber(),
      issuedQty: scope.issuedQty.toNumber(),
      remainingQty: remainingQty.toNumber(),
      uomId: Number(scope.uomId),
      blockedCode: blockedCode(scope, remainingQty, operations.length),
      operations: operations.map((row) => ({
        routingOperationId: Number(row.routing_operation_id),
        operationSeq: row.operation_seq,
        operationName: row.operation_name,
        nameKo: row.name_ko,
        nameVi: row.name_vi,
        routingCode: row.routing.routing_code,
        routingVersion: row.routing.routing_version,
        isDefault: row.routing_operation_id === defaultId,
      })),
      workOrders: workOrders.map((row) => ({
        workOrderId: Number(row.work_order_id),
        workOrderNo: row.work_order_no,
        statusCode: row.status_code,
        orderQty: row.order_qty.toNumber(),
        createdAt: row.created_at.toISOString(),
      })),
    },
    versionNo: nonconformance.version_no,
  };
}

function blockedCode(
  scope: { decidedQty: Prisma.Decimal; productionPlanId: bigint | null },
  remainingQty: Prisma.Decimal,
  operationCount: number,
): BlockedCode | null {
  if (scope.decidedQty.lessThanOrEqualTo(0)) return 'NO_REWORK_DECISION';
  if (remainingQty.lessThanOrEqualTo(0)) return 'FULLY_ISSUED';
  if (scope.productionPlanId === null) return 'NOT_FROM_WORK_ORDER';
  return operationCount === 0 ? 'NO_USABLE_OPERATION' : null;
}

/** 신규 Rev 는 공정 줄을 새 id 로 복사한다 — 원래 줄을 못 쓰면 같은 Routing 의 다른 Rev 에서 순번과 공정이 같은 줄을 찾는다. */
function defaultOperation(usable: OperationRow[], source: OperationRow): OperationRow | undefined {
  return usable.find((row) => row.routing_operation_id === source.routing_operation_id)
    ?? usable.find((row) => row.routing.routing_code === source.routing.routing_code
      && row.operation_seq === source.operation_seq && row.process_id === source.process_id);
}
