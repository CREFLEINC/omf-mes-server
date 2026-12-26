/** 수불 줄의 한쪽 끝 — 방향을 셈하는 데 쓰는 칸만. */
export interface DirectionEnd {
  warehouseId: number;
  locationId: number;
  plantId: number;
  inventoryStatusCode: string;
}

/** 조회 범위 — 보낸 조건 가운데 가장 좁은 것 하나만 본다(위치 > 창고 > 공장). */
export interface DirectionScope {
  locationId?: number;
  warehouseId?: number;
  plantId?: number;
}

export type DirectionCode = 'IN' | 'OUT' | 'MOVE';

/**
 * 조회 범위의 «보유» 재고가 늘면 IN, 줄면 OUT, 그대로면 MOVE.
 *
 * ⛔ 이동 중(IN_TRANSIT)인 쪽은 보유로 세지 않는다 — 잔액 조회가 이동 중을 보유 · 가용에 넣지 않는다(사용자 결정 2026-12-20).
 * 자리만으로 정하면 이동 중으로 보낸 출고가 받을 창고에서 IN 이 되고, 정작 받은 줄(이동 중 → 가용)은 MOVE 가 되어
 * 이력의 들고 남이 화면의 보유 수량과 어긋난다.
 */
export function directionOf(from: DirectionEnd | null, to: DirectionEnd | null, scope: DirectionScope): DirectionCode {
  const held = (end: DirectionEnd | null): boolean =>
    end !== null && end.inventoryStatusCode !== 'IN_TRANSIT' && inScope(end, scope);
  const leaves = held(from);
  const arrives = held(to);
  if (arrives && !leaves) return 'IN';
  if (leaves && !arrives) return 'OUT';
  return 'MOVE';
}

function inScope(end: DirectionEnd, scope: DirectionScope): boolean {
  if (scope.locationId !== undefined) return end.locationId === scope.locationId;
  if (scope.warehouseId !== undefined) return end.warehouseId === scope.warehouseId;
  if (scope.plantId !== undefined) return end.plantId === scope.plantId;
  return true;
}
