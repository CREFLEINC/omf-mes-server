import { Prisma } from '@prisma/client';

import { IF_MAT_MOVE, IF_OTHER_ISSUE, OutboxService, outboxMessageKey } from '../outbox';

/** ERP 재고 송신 메시지의 대상 — 원장 거래 하나. 원장 PK 가 복합이라 영업일은 payload 에 싣는다. */
export const STOCK_SEND_TARGET = 'INVENTORY_TRANSACTION';

/**
 * ERP 로 재고 변동을 보내는 거래 유형(2026-12-11 사용자 결정) — 출고·재고이동·재고조정·W/O 마감 채움.
 * 재공 투입·실적·입고·반납·LOT 분할은 ERP 재고를 바꾸지 않거나 받을 표가 없어 넣지 않는다.
 * `CLOSE_FILL` 은 생산 도메인 상수(`close-adjustment.constants.ts`)와 같은 값이다 — 코어가 도메인을 부르지 않는다.
 * 남은 이동 중 수량의 분실 · 되돌림(`movement-difference.service.ts` · 사용자 결정 2026-12-21)도 보낸다 — 하루 합산 이동의
 * 되돌림은 보내지 않는다(ERP 는 아직 보낸 창고에 둔다 · `PostingInput.erpMove`).
 */
const SENT_TRANSACTION_TYPES: ReadonlySet<string> = new Set([
  'GOODS_ISSUE',
  'STOCK_TRANSFER',
  'INVENTORY_ADJUSTMENT',
  'CLOSE_FILL',
  'IN_TRANSIT_LOSS',
  'IN_TRANSIT_RETURN',
]);

/** 원장 줄의 두 끝 창고. 없는 쪽은 입고·출고다. */
export interface LineWarehouses {
  fromWarehouseId?: number | bigint | null;
  toWarehouseId?: number | bigint | null;
}

/**
 * 이 거래를 어느 ERP 송신에 넣는가 — 창고에서 빠지기만 하는 줄이 있으면 기타출고, 다른 창고로 가는 줄이 있으면
 * 재고이동. 같은 창고 안 이동·입고만 있으면 없다. 무엇을 실제로 보낼지(출하·공급사 반품 제외 등)는 보낼 때 정한다.
 */
export function stockSendInterfaces(transactionTypeCode: string, lines: readonly LineWarehouses[]): string[] {
  if (!SENT_TRANSACTION_TYPES.has(transactionTypeCode)) return [];
  const leaves = lines.some((line) => isSet(line.fromWarehouseId) && !isSet(line.toWarehouseId));
  const crosses = lines.some(
    (line) => isSet(line.fromWarehouseId) && isSet(line.toWarehouseId) &&
      BigInt(line.fromWarehouseId) !== BigInt(line.toWarehouseId),
  );
  return [...(leaves ? [IF_OTHER_ISSUE] : []), ...(crosses ? [IF_MAT_MOVE] : [])];
}

function isSet(id: number | bigint | null | undefined): id is number | bigint {
  return id !== undefined && id !== null;
}

/**
 * 원장 거래 하나를 ERP 재고 송신에 넣는다 — 원장을 쓴 트랜잭션 안에서. 되돌린 거래는 «원 거래의 모양»으로
 * 넣는다(역행은 두 끝이 맞바뀌어 있다) — 보낼 때 원 거래의 행마다 취소 행(C)을 만든다.
 */
export async function enqueueStockSend(
  tx: Prisma.TransactionClient,
  outbox: OutboxService,
  transaction: {
    id: bigint; businessDate: string; typeCode: string; sourceDocumentTypeCode: string; sourceDocumentId: number | bigint;
    lines: readonly LineWarehouses[];
    /** `PostingInput.erpMove`. */
    erpMove?: boolean;
  },
): Promise<void> {
  const shaped = stockSendInterfaces(transaction.typeCode, transaction.lines);
  const moves = transaction.erpMove ?? shaped.includes(IF_MAT_MOVE);
  const interfaces = [...shaped.filter((code) => code !== IF_MAT_MOVE), ...(moves ? [IF_MAT_MOVE] : [])];
  // 출하는 제품출하로 따로 나가 기타출고에 보낼 줄이 없다 — 넣으면 ERP 보내기가 꺼진 서버에 빈 대기로 남는다(사용자 결정 2026-12-17).
  const shipped = interfaces.includes(IF_OTHER_ISSUE) && (await isShipment(tx, transaction));
  for (const interfaceCode of interfaces) {
    if (shipped && interfaceCode === IF_OTHER_ISSUE) continue;
    await outbox.enqueue(tx, {
      interfaceCode,
      messageKey: outboxMessageKey(interfaceCode, String(transaction.id)),
      targetTypeCode: STOCK_SEND_TARGET,
      targetId: transaction.id,
      payload: { businessDate: transaction.businessDate },
    });
  }
}

async function isShipment(
  tx: Prisma.TransactionClient, source: { sourceDocumentTypeCode: string; sourceDocumentId: number | bigint },
): Promise<boolean> {
  if (source.sourceDocumentTypeCode !== 'GOODS_ISSUE') return false;
  const issue = await tx.goods_issue.findUnique({ where: { goods_issue_id: source.sourceDocumentId }, select: { issue_type_code: true } });
  return issue?.issue_type_code === 'SHIPMENT';
}

/** 원 거래가 재고이동 송신을 넣었는가 — 넣지 않은 거래의 되돌림은 취소할 것이 없다. */
export async function movedToErp(tx: Prisma.TransactionClient, originalId: bigint): Promise<boolean> {
  const sent = await tx.integration_message.count({ where: { message_key: outboxMessageKey(IF_MAT_MOVE, String(originalId)) } });
  return sent > 0;
}

/** W/O 최종 마감 소모 송신의 대상 — W/O 하나(사용자 결정 2026-12-14). */
export const CONSUMPTION_SEND_TARGET = 'WORK_ORDER';

/** 키는 원장 송신(원장 id)과 겹치지 않게 대상 유형을 붙인다. */
export function finalConsumptionKey(workOrderId: bigint, interfaceCode = IF_OTHER_ISSUE): string {
  return outboxMessageKey(interfaceCode, `${CONSUMPTION_SEND_TARGET}:${workOrderId}`);
}

/** 반납 입고 상태 — 생산 도메인 상수(`material-return.constants.ts`)와 같은 값이다. 코어가 도메인을 부르지 않는다. */
const RETURN_RECEIVED = 'RECEIVED';

/**
 * W/O 최종 마감 때 그 W/O 의 자재 소모를 기타출고 송신에, 반납 입고가 있으면 재고이동 송신에도 넣는다 — 최종 마감 트랜잭션 안에서
 * (사용자 결정 2026-12-14). 무엇을 보낼지(출고 때 이미 보낸 W/O 인가 · 실제 소모 · 다른 창고 반납)는 보낼 때 정한다 — 최종 마감
 * 뒤에는 넘김·반납이 그 W/O 에 붙지 않아 값이 바뀌지 않는다.
 */
export async function enqueueFinalConsumption(tx: Prisma.TransactionClient, outbox: OutboxService, workOrderId: bigint): Promise<void> {
  const returned = await tx.material_return_line.count({
    where: { work_order_id: workOrderId, material_return: { status_code: RETURN_RECEIVED } },
  });
  // flowtrack 자동 W/O 는 포장 때 백플러시로 소모를 이미 보냈다 — 출고 요청도 받은 넘김도 없으면 여기서 보낼 것이 없다(사용자 결정 2026-12-17).
  const backflushedOnly = await tx.work_order.count({
    where: {
      work_order_id: workOrderId, production_plan: { created_automatically: true },
      material_issue_request: { none: {} }, work_order_close_adjustment_to: { none: {} },
    },
  });
  for (const interfaceCode of [...(backflushedOnly > 0 ? [] : [IF_OTHER_ISSUE]), ...(returned > 0 ? [IF_MAT_MOVE] : [])]) {
    await outbox.enqueue(tx, {
      interfaceCode,
      messageKey: finalConsumptionKey(workOrderId, interfaceCode),
      targetTypeCode: CONSUMPTION_SEND_TARGET,
      targetId: workOrderId,
      payload: {},
    });
  }
}
