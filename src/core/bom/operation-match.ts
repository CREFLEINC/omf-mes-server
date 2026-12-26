import { Prisma } from '@prisma/client';

/**
 * W/O 공정 줄에 투입하는 BOM 구성품의 조건 — 배포(`src/production/work-order/`)와 부족 조회
 * (`src/logistics/material-issue-request/`)가 갈리면 화면의 소요와 출고요청이 달라져 한 곳에 둔다.
 *
 * 공정 줄 id 가 아니라 같은 품목 Routing 의 (공정 순번 · 공정)으로 맞춘다 — 신규 Rev 는 줄을 새 id 로
 * 복사하는데 구성품은 옛 Rev 줄을 가리킨 채 남는다. id 로 맞추면 Rev 를 바꿀 때마다 구성품을 하나씩
 * 다시 골라야 했다(사용자 2026-12-13). 공정 줄이 없으면 null — 담을 구성품이 없다.
 */
export async function operationComponentWhere(
  db: Pick<Prisma.TransactionClient, 'routing_operation'>,
  routingOperationId: bigint,
): Promise<Prisma.bom_componentWhereInput | null> {
  const operation = await db.routing_operation.findUnique({
    where: { routing_operation_id: routingOperationId },
    select: OPERATION_MATCH_SELECT,
  });
  return operation === null ? null : { routing_operation: { is: sameOperationWhere(operation) } };
}

/** 공정 맞추기에 쓰는 세 칸. */
export const OPERATION_MATCH_SELECT = { operation_seq: true, process_id: true, routing: { select: { item_id: true } } } satisfies Prisma.routing_operationSelect;
type OperationMatch = Prisma.routing_operationGetPayload<{ select: typeof OPERATION_MATCH_SELECT }>;

export const sameOperationWhere = (operation: OperationMatch): Prisma.routing_operationWhereInput => ({
  operation_seq: operation.operation_seq,
  process_id: operation.process_id,
  routing: { is: { item_id: operation.routing.item_id } },
});

/** 두 줄이 같은 공정인가 — `sameOperationWhere` 를 메모리에서 본다(여러 W/O 를 한 번에 맞출 때). */
export const isSameOperation = (a: OperationMatch, b: OperationMatch): boolean =>
  a.operation_seq === b.operation_seq && a.process_id === b.process_id && a.routing.item_id === b.routing.item_id;
