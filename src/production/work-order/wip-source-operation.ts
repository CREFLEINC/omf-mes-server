import { Prisma } from '@prisma/client';

import { MES_MANAGED_OPERATION } from '../../core/work-order';

/** W/O 공정의 바로 앞 공정 — 반제품 후보·목록 고르기 단추·반제품 대조 대상이 같은 판정을 쓴다(피처 018 FR-009a · K-3). */
export interface WipSourceOperation {
  operationSeq: number;
  processId: bigint;
  processCode: string;
  processName: string;
  /** 베트남어 화면이 processName 대신 보인다 — 없으면 null. */
  processNameVi: string | null;
}

interface OperationRow {
  operation_seq: number;
  is_subcontract: boolean;
  process: { process_id: bigint; process_code: string; process_name: string; name_vi: string | null };
}

/**
 * Routing 의 MES 관리 공정에서 순번이 `seq` 보다 작은 것 중 가장 큰 공정(꺼진 공정은 부르는 쪽이 빼고 넘긴다) — 016 `isPreviousOperation` 과 같은 판정이다. 없거나 외주면 null(외주 공정은 범위 밖).
 * 선후행(`work_order_dependency`)은 보지 않는다(K-3).
 */
export function previousOperation(operations: readonly OperationRow[], seq: number): WipSourceOperation | null {
  const before = operations.filter((operation) => operation.operation_seq < seq);
  if (before.length === 0) return null;
  const previous = before.reduce((a, b) => (b.operation_seq > a.operation_seq ? b : a));
  if (previous.is_subcontract) return null;
  return {
    operationSeq: previous.operation_seq, processId: previous.process.process_id,
    processCode: previous.process.process_code, processName: previous.process.process_name, processNameVi: previous.process.name_vi,
  };
}

/** Routing 공정 줄마다 바로 앞 공정 — 목록·단건이 한 번에(Routing 하나당 질의 한 번). */
export async function wipSourceOperations(
  db: Pick<Prisma.TransactionClient, 'routing_operation'>, routingOperationIds: readonly bigint[],
): Promise<Map<bigint, WipSourceOperation | null>> {
  const ids = [...new Set(routingOperationIds)];
  if (ids.length === 0) return new Map();
  const targets = await db.routing_operation.findMany({
    where: { routing_operation_id: { in: ids } }, select: { routing_operation_id: true, routing_id: true, operation_seq: true },
  });
  const siblings = await db.routing_operation.findMany({
    where: { routing_id: { in: [...new Set(targets.map((row) => row.routing_id))] }, ...MES_MANAGED_OPERATION },
    select: { routing_id: true, operation_seq: true, is_subcontract: true, process: { select: { process_id: true, process_code: true, process_name: true, name_vi: true } } },
  });
  return new Map(targets.map((target) => [
    target.routing_operation_id,
    previousOperation(siblings.filter((row) => row.routing_id === target.routing_id), target.operation_seq),
  ]));
}

/** 계약 `WipSourceOperation` — 응답 모양. */
export function wipSourceOperationView(operation: WipSourceOperation | null) {
  return operation === null ? null : {
    operationSeq: operation.operationSeq, processCode: operation.processCode, processName: operation.processName, processNameVi: operation.processNameVi,
  };
}
