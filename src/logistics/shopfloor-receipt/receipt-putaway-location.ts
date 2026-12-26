import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { VERDICT_MESSAGES, VerdictLocation, designationAddable, loadVerdictLocation, verdictOf } from '../putaway-direct/location-verdict';
import type { ShopfloorReceiptCreate } from './shopfloor-receipt.service';

type Db = Pick<Prisma.TransactionClient, 'goods_issue' | 'location' | 'location_item' | 'warehouse' | 'lot'>;

export const PUTAWAY_LOCATION_MESSAGES = {
  noArrival: 'W/O 로 바로 받는 자재는 위치를 지정할 수 없습니다.',
  nothingReceived: '받은 수량이 없는 줄에는 위치를 지정할 수 없습니다.',
  alreadyStocked: '이 출고는 받으면서 위치를 지정할 수 없습니다. 받은 뒤 적치 메뉴에서 옮기세요.',
  otherWarehouse: '이 출고가 도착한 창고의 위치가 아닙니다.',
} as const;

/** 미지정 위치로 받아 그 위치의 보관 품목에 더할 짝(FR-017a — 적치와 같다). */
export interface PutawayDesignation { location_id: bigint; item_id: bigint }

/**
 * 받으면서 바로 둘 위치(`lines[].putawayLocationId` · 사용자 승인 2026-12-26)의 판정 — 적치(`verdictOf`)와 같은 규칙에
 * 「출고가 도착한 창고 안」을 더한다. 받은 양을 이동 중에서 그 위치로 바로 세우므로 이동 중 출고만 받는다
 * (아닌 출고는 확정 때 이미 도착 위치 재고가 됐다 — 옮기는 것은 적치의 일이다).
 */
export async function planLinePutaway(db: Db, input: ShopfloorReceiptCreate): Promise<PutawayDesignation[]> {
  const picked = input.lines.flatMap((line, index) => (line.putawayLocationId == null ? [] : [{ line, at: `lines[${index}]`, locationId: BigInt(line.putawayLocationId) }]));
  if (picked.length === 0) return [];
  const [issue, arrival, lots] = await Promise.all([
    db.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: input.goodsIssueId }, select: { in_transit: true } }),
    input.destinationLocationId == null
      ? Promise.resolve(null)
      : db.location.findUniqueOrThrow({ where: { location_id: input.destinationLocationId }, select: { warehouse_id: true } }),
    db.lot.findMany({
      where: { lot_id: { in: picked.map(({ line }) => BigInt(line.lotId)) } },
      select: { lot_id: true, plant_id: true, item_id: true, status_code: true },
    }),
  ]);
  const lotOf = new Map(lots.map((lot) => [lot.lot_id, lot]));
  const locations = new Map<bigint, VerdictLocation | null>();
  const errors: ErrorItem[] = [];
  const designations = new Map<string, PutawayDesignation>();
  let confirmNeeded: ErrorItem | null = null;
  for (const { line, at, locationId } of picked) {
    const reject = (code: string, message: string) => errors.push(field(`${at}.putawayLocationId`, code, message));
    const lot = lotOf.get(BigInt(line.lotId));
    if (arrival === null) { reject(ERROR_CODE.INVALID, PUTAWAY_LOCATION_MESSAGES.noArrival); continue; }
    if (line.receivedQty <= 0) { reject(ERROR_CODE.INVALID, PUTAWAY_LOCATION_MESSAGES.nothingReceived); continue; }
    if (!issue.in_transit) { reject(ERROR_CODE.INVALID, PUTAWAY_LOCATION_MESSAGES.alreadyStocked); continue; }
    // LOT 은 앞의 출고 줄 대조가 이미 봤다 — 여기서 없으면 그 대조가 뚫린 것이다.
    if (lot === undefined) throw new Error(`수령 줄의 LOT 이 없다: ${line.lotId}`);
    if (!locations.has(locationId)) locations.set(locationId, await loadVerdictLocation(db, { locationId }));
    const location = locations.get(locationId) as VerdictLocation | null;
    const verdict = verdictOf(location, { plantId: lot.plant_id, itemId: lot.item_id, defective: lot.status_code === 'DEFECTIVE' });
    // 찾을 수 있는 위치면 다른 판정보다 먼저 창고를 본다 — 남의 창고 위치에 「지정 위치가 아니다」를 묻지 않는다.
    const reachable = location !== null && verdict !== 'NOT_FOUND' && verdict !== 'INACTIVE' && verdict !== 'OTHER_PLANT';
    if (reachable && location.warehouseId !== arrival.warehouse_id) { reject(ERROR_CODE.INVALID, PUTAWAY_LOCATION_MESSAGES.otherWarehouse); continue; }
    if (location === null || (verdict !== 'DESIGNATED' && verdict !== 'UNDESIGNATED')) { reject(verdict, VERDICT_MESSAGES[verdict]); continue; }
    if (verdict === 'UNDESIGNATED' && line.confirmUndesignated !== true) {
      confirmNeeded ??= field(`${at}.confirmUndesignated`, 'UNDESIGNATED_NEEDS_CONFIRM', VERDICT_MESSAGES.UNDESIGNATED);
    }
    if (designationAddable(verdict, location)) designations.set(`${locationId}:${lot.item_id}`, { location_id: locationId, item_id: lot.item_id });
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  if (confirmNeeded !== null) throw new ContractException(HttpStatus.CONFLICT, [confirmNeeded]);
  return [...designations.values()];
}
