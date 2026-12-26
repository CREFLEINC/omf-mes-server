import { Prisma } from '@prisma/client';

import { RECEIPT_STATUS_OF_LOT } from '../../logistics/goods-receipt/receipt-gate';
import { FinalCloseProbe } from './final-close';
import { Holding, WorkOrderIssue, fieldReturnPending, holdingCaps, holdingsOf, issueCandidates, latestWorkOrderIssues } from './return-attribution';
import { ItemRoom, LotRoom, lotReturnRoom } from './return-room';
import { ReturnRooms, loadItemRooms } from './return-room-load';

/** 반납 대상 LOT 유형 — 자재와, 창고에서 W/O 로 출고받은 반제품(생산 LOT · omf-all-around#513). */
const RETURNABLE_LOT_TYPES = new Set(['MATERIAL', 'PRODUCTION']);
const ZERO = new Prisma.Decimal(0);

/** 그 LOT 을 가진 W/O 하나의 몫 — 반납 줄은 이 몫들로 나눠 귀속된다. */
export interface ReturnShare {
  holding: Holding;
  /** LOT 상한 — 이 W/O 가 가진 양 − 그 W/O 귀속 반납 − 그 W/O 가 버린 양(폐기·퍼지). */
  lotCap: Prisma.Decimal;
  /** 이 W/O · 이 품목의 반납 여지 — 셀 수 없으면 `null`(LOT 상한만 본다). 같은 요청의 줄들이 함께 쓴다. */
  room: ItemRoom | null;
  /** 이 W/O 가 최종 마감(017) — 이 몫의 반납은 귀속 없음이 된다. */
  finalized: boolean;
  /** 이 W/O 의 현장 반납 중 아직 창고 반납이 붙지 않은 양 — W/O 를 고르지 않은 반납도 이만큼 먼저 받는다(omf-all-around#514). */
  fieldPending: Prisma.Decimal;
}

/** 반납할 수 있는 LOT 하나 — LOT 조회(§1)와 등록(§4)이 같은 판정을 쓴다. */
export interface ReturnLotFacts {
  lotId: bigint; lotNo: string; plantId: bigint; statusCode: string;
  itemId: bigint; itemCode: string; itemName: string; itemSpec: string | null;
  uomId: bigint; uomCode: string; decimalScale: number;
  /** 가장 최근 W/O 출고 라인 — 재고가 나온 자리(출고 창고·도착 위치)와 반납 줄이 거는 출고 라인. */
  issue: WorkOrderIssue;
  /** 그 LOT 을 가진 W/O 들 — 귀속 순서(가장 늦게 받은 W/O 먼저, 출고 W/O 마지막). 반납 여지가 없는 몫은 빠진다. 현장 반납이 남은 몫은 나누기가 먼저 채운다(`fieldPending`). */
  shares: ReturnShare[];
  /** 그 LOT 을 지금 가진 W/O 전부와 LOT 상한 — 반납 여지가 없어 `shares` 에서 빠진 W/O 도 있다(고른 W/O 가 남의 것인지, 왜 0 인지 가린다). */
  holderCaps: Map<bigint, Prisma.Decimal>;
  /** 먼저 귀속될 W/O — LOT 조회가 보이는 W/O. 현장 반납이 남은 W/O 가 있으면 그 W/O(omf-all-around#514). */
  holder: Holding;
  /** 몫들을 합친 받는 상한과 남은 양 참고값(`return-room.ts`). */
  returnable: Prisma.Decimal;
  suggested: Prisma.Decimal;
  /** 먼저 귀속될 W/O 가 최종 마감(017). */
  finalized: boolean;
}

/** 같은 요청의 앞 줄이 쓴 여지(`used`)를 빼고 몫마다 받는 상한·남은 양을 센다. */
export function shareRooms(lot: Pick<ReturnLotFacts, 'itemId' | 'decimalScale'>, shares: readonly ReturnShare[], used?: ReadonlyMap<string, Prisma.Decimal>): LotRoom[] {
  return shares.map((share) => lotReturnRoom(share.lotCap, share.room, lot.decimalScale, used?.get(roomKey(share.holding.workOrderId, lot.itemId))));
}

/** 막힘 — 없음(단말이면 단말 공장 밖도) · 반납 대상 아님(FR-003·US1-4) · 남은 양 없음. */
export type ReturnLotBlock = 'NOT_FOUND' | 'NOT_RETURNABLE' | 'NOTHING_TO_RETURN';

type Db = Prisma.TransactionClient;

/**
 * LOT 마다 반납 판정. `lock` 은 반납 등록 트랜잭션 안에서만 켠다 — 가진 W/O 를 `FOR SHARE` 로 읽는다(017 최종 마감과 줄 세우기). 반납 대상 = 자재 LOT 또는 생산 LOT 이고, 입고 상태가 정해지는 LOT 상태(정상·불량 — 적치 009 와 같은 표)이고,
 * W/O 출고 이력이 있는 것 — 생산 LOT 은 창고에서 W/O 로 출고받은 것만 해당한다(재공에서 바로 투입받은 몫은 018 되돌림). 공정 반제품(WIP)·제품 LOT 은 반납 대상이 아니다. `plantId` 가 있으면 그 공장 LOT 만 본다.
 */
export async function loadReturnLots(
  db: Db, probe: FinalCloseProbe, lotIds: readonly bigint[], plantId: bigint | null, lock = false,
): Promise<Map<bigint, ReturnLotFacts | ReturnLotBlock>> {
  const lots = await db.lot.findMany({
    where: { lot_id: { in: [...new Set(lotIds)] }, ...(plantId === null ? {} : { plant_id: plantId }) },
    select: {
      lot_id: true, lot_no: true, plant_id: true, lot_type_code: true, status_code: true,
      item: { select: { item_id: true, item_code: true, item_name: true, erp_spec: true } },
      uom: { select: { uom_id: true, uom_code: true, decimal_scale: true } },
    },
  });
  const latest = latestWorkOrderIssues(await issueCandidates(db, lots.map((lot) => lot.lot_id)));
  const holdings = new Map([...latest].map(([lotId, issue]) => [lotId, holdingsOf(issue)]));
  const holderIds = [...new Set([...holdings.values()].flat().map((holding) => holding.workOrderId))];
  const finalized = await probe.finalizedWorkOrders(db, holderIds, { lock });
  const rooms = await roomsByHolder(db, lots.flatMap((lot) => (!RETURNABLE_LOT_TYPES.has(lot.lot_type_code) ? [] : (holdings.get(lot.lot_id) ?? [])
    .map((holding) => ({ workOrderId: holding.workOrderId, itemId: lot.item.item_id })))));

  const result = new Map<bigint, ReturnLotFacts | ReturnLotBlock>(lotIds.map((id) => [id, 'NOT_FOUND']));
  for (const lot of lots) {
    const issue = latest.get(lot.lot_id);
    const held = holdings.get(lot.lot_id) ?? [];
    if (!RETURNABLE_LOT_TYPES.has(lot.lot_type_code) || RECEIPT_STATUS_OF_LOT[lot.status_code] === undefined || issue === undefined) {
      result.set(lot.lot_id, 'NOT_RETURNABLE');
      continue;
    }
    const all = holdingCaps(issue, held, finalized).map(({ holding, cap }) => {
      const mine = rooms.get(holding.workOrderId);
      return {
        holding, lotCap: Prisma.Decimal.min(cap, mine?.discardedLots.get(lot.lot_id) ?? cap), room: mine?.items.get(lot.item.item_id) ?? null,
        finalized: finalized.has(holding.workOrderId), fieldPending: fieldReturnPending(issue, holding.workOrderId),
      };
    });
    const facts = { itemId: lot.item.item_id, decimalScale: lot.uom.decimal_scale };
    const shareRoom = shareRooms(facts, all);
    const shares = all.filter((_, index) => shareRoom[index].returnable.greaterThan(0));
    const open = shareRoom.filter((room) => room.returnable.greaterThan(0));
    if (shares.length === 0) {
      result.set(lot.lot_id, 'NOTHING_TO_RETURN');
      continue;
    }
    const first = shares.find((share) => share.fieldPending.greaterThan(0)) ?? shares[0];
    result.set(lot.lot_id, {
      lotId: lot.lot_id, lotNo: lot.lot_no, plantId: lot.plant_id, statusCode: lot.status_code,
      itemId: lot.item.item_id, itemCode: lot.item.item_code, itemName: lot.item.item_name, itemSpec: lot.item.erp_spec,
      uomId: lot.uom.uom_id, uomCode: lot.uom.uom_code, decimalScale: lot.uom.decimal_scale,
      issue, shares, holderCaps: new Map(all.map((share) => [share.holding.workOrderId, share.lotCap])), holder: first.holding, finalized: first.finalized,
      returnable: open.reduce((acc, room) => acc.plus(room.returnable), ZERO),
      suggested: open.reduce((acc, room) => acc.plus(room.suggested), ZERO),
    });
  }
  return result;
}

export const roomKey = (workOrderId: bigint, itemId: bigint) => `${workOrderId}:${itemId}`;

/** 가진 W/O 마다 그 W/O 의 반납 여지를 한 번에 센다. */
async function roomsByHolder(db: Db, pairs: readonly { workOrderId: bigint; itemId: bigint }[]): Promise<Map<bigint, ReturnRooms>> {
  const items = new Map<bigint, bigint[]>();
  for (const { workOrderId, itemId } of pairs) items.set(workOrderId, [...(items.get(workOrderId) ?? []), itemId]);
  const rooms = new Map<bigint, ReturnRooms>();
  for (const [workOrderId, itemIds] of items) rooms.set(workOrderId, await loadItemRooms(db, workOrderId, itemIds));
  return rooms;
}
