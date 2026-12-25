import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export const INBOUND_LOT_TARGET = 'INBOUND_LOT';
/** 공장간 이동 도착 검사(사용자 결정 2026-12-25) — 도착 한 건의 품목마다 하나, LOT 묶음은 `inspection_request_lot` 이 든다. */
export const TRANSFER_ARRIVAL_TARGET = 'TRANSFER_ARRIVAL';

/** 「묶음 IQC」 — LOT 여럿을 결과에 매칭하고 검사 단위(`…/inspection-requests/{id}:confirm`)로 한 번에 확정하는 요청. */
export const isBundleIqcTarget = (targetTypeCode: string): boolean =>
  targetTypeCode === INBOUND_LOT_TARGET || targetTypeCode === TRANSFER_ARRIVAL_TARGET;

export interface RequestLotKey {
  lot_id: bigint | null;
  /** 옛 호출자·목은 이 칸을 모를 수 있다 — 없으면 NULL 과 같다. */
  inbound_lot_id?: bigint | null;
  /** 도착 검사는 이 둘로 LOT 묶음을 찾는다 — 안 주면 도착 검사의 LOT 은 빈 목록이다. */
  inspection_request_id?: bigint;
  target_type_code?: string;
}

/**
 * 묶음 IQC 의 LOT 조건 — 입하 LOT 요청은 그 입하 LOT 의 자재 관리 LOT, 도착 검사는 요청에 묶어 둔 LOT.
 * ⛔ 도착한 LOT 의 `inbound_lot_id` 는 보낸 공장의 원래 입하 LOT 이다 — 그 칸으로 도착 검사의 LOT 을 찾지 않는다.
 * 묶음 IQC 가 아니면 `null`.
 */
export function bundleLotWhere(
  request: { inspection_request_id: bigint; target_type_code: string; inbound_lot_id: bigint | null },
): Prisma.lotWhereInput | null {
  if (request.target_type_code === TRANSFER_ARRIVAL_TARGET) {
    return { inspection_request_lot: { some: { inspection_request_id: request.inspection_request_id } } };
  }
  if (request.target_type_code === INBOUND_LOT_TARGET && request.inbound_lot_id !== null) return { inbound_lot_id: request.inbound_lot_id };
  return null;
}

/**
 * 「요청의 LOT 들」 — `lot_id` 가 있으면 그 LOT 하나(옛 IQC 행·이전된 옛 요청·PQC·OQC), 도착 검사면 요청에 묶어 둔 LOT, 없으면 입하 LOT 의
 * 자재 관리 LOT 전부(분할 자식도 `inbound_lot_id` 를 이어받아 함께 온다 · 피처 005 R-9).
 * ⛔ 이전된 옛 요청은 `inbound_lot_id` 도 갖지만 `lot_id` 를 먼저 본다 — 옛 선별 자식까지 끌어오면 결과가 바뀐다.
 */
export async function requestLotIds(tx: Tx, request: RequestLotKey): Promise<bigint[]> {
  if (request.lot_id !== null) return [request.lot_id];
  if (request.target_type_code === TRANSFER_ARRIVAL_TARGET) {
    if (request.inspection_request_id === undefined) return [];
    const links = await tx.inspection_request_lot.findMany({
      where: { inspection_request_id: request.inspection_request_id }, orderBy: { lot_id: 'asc' }, select: { lot_id: true },
    });
    return links.map((link) => link.lot_id);
  }
  if ((request.inbound_lot_id ?? null) === null) return [];
  const lots = await tx.lot.findMany({
    where: { inbound_lot_id: request.inbound_lot_id as bigint },
    orderBy: { lot_id: 'asc' },
    select: { lot_id: true },
  });
  return lots.map((lot) => lot.lot_id);
}
