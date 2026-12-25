import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/** 계약 `InspectionConfirmCancelBlocker.code`. */
export type ConfirmCancelBlockerCode =
  | 'INBOUND_LOT_FINALIZED' | 'GOODS_RECEIVED' | 'STOCK_MOVED' | 'DISPOSITION_STARTED' | 'CONCESSION_EXISTS' | 'LOT_STATUS_CHANGED';

export interface ConfirmCancelBlocker {
  scope: 'screen';
  code: ConfirmCancelBlockerCode;
  message: string;
  lotNos: string[];
}

/** 막힘마다 걸린 자재 관리 LOT 번호. 비면 그 막힘이 없다. */
export interface ConfirmCancelFacts {
  receivedLotNos: string[];
  /** 도착 검사만 — 확정 뒤 재고가 도착 때와 달라진 LOT. 입하 LOT 검사에는 칸이 없다. */
  movedLotNos?: string[];
  dispositionLotNos: string[];
  concessionLotNos: string[];
  statusChangedLotNos: string[];
}

/** 문장을 통째로 적는다 — 베트남어 표(`messages-vi`)가 문장 하나를 찾아 바꾼다. */
const MESSAGE: Record<Exclude<ConfirmCancelBlockerCode, 'INBOUND_LOT_FINALIZED'>, (lotNos: string) => string> = {
  GOODS_RECEIVED: (lotNos) => `입고된 자재 관리 LOT 이 있어 확정을 취소할 수 없습니다 — ${lotNos}`,
  STOCK_MOVED: (lotNos) => `확정 뒤 재고가 움직인 자재 관리 LOT 이 있어 확정을 취소할 수 없습니다 — ${lotNos}`,
  DISPOSITION_STARTED: (lotNos) => `부적합 처분 판정이 시작돼 확정을 취소할 수 없습니다 — ${lotNos}`,
  CONCESSION_EXISTS: (lotNos) => `부적합에 특채가 있어 확정을 취소할 수 없습니다 — ${lotNos}`,
  LOT_STATUS_CHANGED: (lotNos) => `확정 뒤 자재 관리 LOT 상태가 다른 이유로 바뀌어 확정을 취소할 수 없습니다 — ${lotNos}`,
};

/**
 * 판정 확정 취소를 막는 까닭(R-13 · plan 확인할 것 4) — 입고·처분·특채·IQC 밖 상태 변경이 확정 뒤에 쌓였으면 되돌리지 않는다.
 * 순서는 고정이고 LOT 번호는 번호 순·중복 없이.
 */
export function confirmCancelBlockers(facts: ConfirmCancelFacts): ConfirmCancelBlocker[] {
  const entries: [Exclude<ConfirmCancelBlockerCode, 'INBOUND_LOT_FINALIZED'>, string[]][] = [
    ['GOODS_RECEIVED', facts.receivedLotNos],
    ['STOCK_MOVED', facts.movedLotNos ?? []],
    ['DISPOSITION_STARTED', facts.dispositionLotNos],
    ['CONCESSION_EXISTS', facts.concessionLotNos],
    ['LOT_STATUS_CHANGED', facts.statusChangedLotNos],
  ];
  return entries
    .filter(([, lotNos]) => lotNos.length > 0)
    .map(([code, lotNos]) => {
      const sorted = [...new Set(lotNos)].sort();
      return { scope: 'screen' as const, code, message: MESSAGE[code](sorted.join(', ')), lotNos: sorted };
    });
}

/**
 * 최종 마감(R-24)된 입하 LOT 의 검사는 확정을 되돌리지 않는다 — 막힘 맨 앞에 LOT 전부로 싣는다. 입하 LOT 행을 `FOR SHARE` 로 잡아
 * 동시 최종 마감(`FOR UPDATE`)과 줄을 세운다.
 */
export async function finalizedBlocker(tx: Tx, inboundLotId: bigint, lotNos: readonly string[]): Promise<ConfirmCancelBlocker | null> {
  const [row] = await tx.$queryRaw<{ status_code: string }[]>`
    SELECT status_code FROM trace.inbound_lot WHERE inbound_lot_id = ${inboundLotId} FOR SHARE`;
  if (row?.status_code !== 'FINALIZED') return null;
  const sorted = [...new Set(lotNos)].sort();
  return { scope: 'screen', code: 'INBOUND_LOT_FINALIZED', message: `최종 마감된 입하 LOT 이라 확정을 취소할 수 없습니다 — ${sorted.join(', ')}`, lotNos: sorted };
}

/**
 * 그 확정이 만든 부적합 — 확정 시각에 태어났고 아직 취소되지 않은 것. 앞 주기(재작업 재검사 전)의 부적합은 뺀다.
 * 공장간 반송으로 보낸 공장에 돌아온 불량(`return_stock_transfer_id`)도 뺀다 — 이 검사 의뢰를 물려받았을 뿐 다른 공장이 처분할 건이다.
 */
export function confirmMadeNonconformanceWhere(inspectionRequestId: bigint, confirmedAt: Date): Prisma.nonconformanceWhereInput {
  return { inspection_request_id: inspectionRequestId, status_code: { not: 'CANCELLED' }, opened_at: { gte: confirmedAt }, return_stock_transfer_id: null };
}

export async function confirmMadeNonconformanceIds(tx: Tx, inspectionRequestId: bigint, confirmedAt: Date): Promise<bigint[]> {
  const rows = await tx.nonconformance.findMany({
    where: confirmMadeNonconformanceWhere(inspectionRequestId, confirmedAt),
    select: { nonconformance_id: true },
    orderBy: { nonconformance_id: 'asc' },
  });
  return rows.map((row) => row.nonconformance_id);
}

export async function loadConfirmCancelFacts(
  tx: Tx,
  input: {
    inspectionRequestId: bigint; lots: readonly { lot_id: bigint; lot_no: string }[]; confirmedAt: Date; nonconformanceIds: bigint[];
    /** 도착 검사면 그 이동 전표 — 「입고됨」 대신 「재고가 움직였나」를 본다(도착 LOT 은 보낸 공장에서 이미 입고된 LOT 이다). */
    arrivalStockTransferId?: bigint | null;
  },
): Promise<ConfirmCancelFacts> {
  const lotIds = input.lots.map((lot) => lot.lot_id);
  const noOf = new Map(input.lots.map((lot) => [lot.lot_id, lot.lot_no]));
  const nos = (ids: Iterable<bigint>): string[] => [...ids].map((id) => noOf.get(id) ?? String(id));
  if (lotIds.length === 0) return { receivedLotNos: [], dispositionLotNos: [], concessionLotNos: [], statusChangedLotNos: [] };
  const ncIds = input.nonconformanceIds;
  const arrivalId = input.arrivalStockTransferId ?? null;
  const [received, decided, concessions, changed] = await Promise.all([
    arrivalId !== null ? [] : tx.goods_receipt_line.findMany({
      where: { lot_id: { in: lotIds }, goods_receipt: { status_code: { not: 'CANCELLED' } } },
      select: { lot_id: true },
    }),
    ncIds.length === 0 ? [] : tx.nonconformance_lot.findMany({
      where: { nonconformance_id: { in: ncIds }, nonconformance: { disposition_decision: { some: {} } } },
      select: { lot_id: true },
    }),
    // 반려된 특채는 쓰이지 않으므로 막지 않는다.
    ncIds.length === 0 ? [] : tx.concession.findMany({
      where: { nonconformance_id: { in: ncIds }, status_code: { not: 'REJECTED' } },
      select: { lot_id: true },
    }),
    // 확정이 남긴 이력(원천 = 이 요청)과 같은 시각의 것도 그 밖이면 다른 사건이다.
    tx.lot_status_event.findMany({
      where: {
        lot_id: { in: lotIds },
        changed_at: { gte: input.confirmedAt },
        OR: [
          { source_document_type_code: null },
          { source_document_type_code: { not: 'INSPECTION_REQUEST' } },
          { source_document_id: { not: input.inspectionRequestId } },
        ],
      },
      select: { lot_id: true },
    }),
  ]);
  return {
    ...(arrivalId === null ? {} : { movedLotNos: nos(await arrivalMovedLotIds(tx, arrivalId, lotIds)) }),
    receivedLotNos: nos(new Set(received.map((row) => row.lot_id))),
    dispositionLotNos: nos(new Set(decided.map((row) => row.lot_id))),
    concessionLotNos: nos(new Set(concessions.map((row) => row.lot_id))),
    statusChangedLotNos: nos(new Set(changed.map((row) => row.lot_id))),
  };
}

/**
 * 도착이 넣은 그대로가 아닌 LOT — 도착 창고에 받은 수량 전부가 예약 · 집힘 없이 남아 있어야 「그대로」다. 합격으로 풀린 뒤
 * 피킹 · 출고 · 다른 창고로 이동 · 분할이 있었으면 걸린다(창고 안 위치 이동은 걸리지 않는다).
 */
async function arrivalMovedLotIds(tx: Tx, stockTransferId: bigint, lotIds: readonly bigint[]): Promise<bigint[]> {
  const [lines, balances] = await Promise.all([
    tx.stock_transfer_line.findMany({
      where: { stock_transfer_id: stockTransferId, lot_id: { in: [...lotIds] } },
      select: { lot_id: true, received_qty: true, stock_transfer: { select: { to_warehouse_id: true } } },
    }),
    tx.inventory_balance.findMany({
      where: { lot_id: { in: [...lotIds] } },
      select: { lot_id: true, warehouse_id: true, on_hand_qty: true, reserved_qty: true, picked_qty: true },
    }),
  ]);
  const moved: bigint[] = [];
  for (const line of lines) {
    const own = balances.filter((balance) => balance.lot_id === line.lot_id);
    const touched = own.some((balance) => !balance.reserved_qty.isZero() || !balance.picked_qty.isZero());
    const kept = own
      .filter((balance) => balance.warehouse_id === line.stock_transfer.to_warehouse_id)
      .reduce((sum, balance) => sum.plus(balance.on_hand_qty), new Prisma.Decimal(0));
    if (touched || !kept.equals(line.received_qty ?? 0)) moved.push(line.lot_id);
  }
  return moved;
}
