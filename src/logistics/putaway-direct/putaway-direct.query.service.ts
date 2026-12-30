import { HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException } from '../../common/errors';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { ItemShortage, ShortageView, itemShortages, shortageView } from '../material-readiness/item-shortage';
import {
  DesignatedGroupView, TemporaryWarehouseView, VERDICT_MESSAGES, VerdictCode, designationAddable, designationsOf, loadVerdictLocation, locationPaths,
  verdictOf,
} from './location-verdict';
import {
  PENDING_REASON_MESSAGES, PendingLotFacts, PendingLotView, PendingReason, pendingLotFacts, pendingLotView, pendingLotsOfPlant, pendingReasonOf,
} from './pending-lot-query';

export interface PendingLotQuery { plantId?: number; lotId?: number; q?: string; sort?: 'shortage'; page?: number; size?: number }

/** 계약 `PutawayPendingLotListItem`. */
export type PendingLotListItem = PendingLotView & ShortageView;

export interface PutAwayPlace { warehouseName: string; locationCode: string; locationPath: string; putawayModeCode?: string }

export interface PendingLotLookup {
  lotId?: number; lotNo: string; found: boolean; eligible: boolean; reasonCode?: PendingReason;
  putAway?: PutAwayPlace; putawayTaskIds?: number[]; lot?: PendingLotView;
  designated?: DesignatedGroupView[]; temporaryWarehouses?: TemporaryWarehouseView[];
}

export interface LocationCheckView {
  verdictCode: VerdictCode; locationId?: number; locationCode: string; locationPath?: string;
  warehouseId?: number; warehouseName?: string; isDefectWarehouse?: boolean; message: string;
  /** 미지정 위치 적치로 기록하면 이 위치의 보관 품목에 이 품목이 더해지는가(FR-017a) — PDA 확인 문구가 이 값을 본다. */
  designationAddable: boolean;
}

/** 읽기는 트랜잭션 밖(`PrismaService`)에서도, 적치 쓰기의 트랜잭션 안에서도 돈다. */
type PutawayDirectDb = Parameters<typeof pendingLotFacts>[0] & Pick<PrismaService, 'location'>;

/** 지시 없는 적치의 읽기 셋(피처 009 contracts §1~§3) — 화면 M-01-05·M-01-07. 공장은 단말이면 단말 공장, 세션이면 질의 공장. */
@Injectable()
export class PutawayDirectQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `warehouseId` 는 창고가 정해진 단말의 창고 — 그 창고에 둘 LOT 만 싣는다(세션·창고 없는 단말은 `null`).
   * 모자란 양은 이 목록의 LOT 을 빼지 않은 값이다 — 적치하면 풀릴 부족이라 먼저 적치하게 보인다.
   */
  async list(plantId: bigint, query: PendingLotQuery, warehouseId: bigint | null): Promise<PagedResponse<PendingLotListItem>> {
    const page = pageRequest({ page: query.page ?? 1, size: query.size ?? 100 });
    const rows = await pendingLotsOfPlant(this.prisma, plantId, { lotId: query.lotId === undefined ? undefined : BigInt(query.lotId), warehouseId, q: query.q });
    const shortages = await itemShortages(this.prisma, plantId, rows.map((row) => row.itemId));
    // 불량 LOT 은 적치해도 생산에 쓰지 못한다 — 급한 자재로 보이지 않게 한다.
    const shortageOf = (row: PendingLotFacts): ItemShortage | undefined => (row.statusCode === 'DEFECTIVE' ? undefined : shortages.get(row.itemId));
    const sorted = query.sort === 'shortage' ? [...rows].sort((a, b) => compareDate(shortageOf(a), shortageOf(b))) : rows;
    return pagedResponse(sorted.slice(page.skip, page.skip + page.take).map((row) => ({ ...pendingLotView(row), ...shortageView(shortageOf(row)) })), rows.length, page);
  }

  async lookup(plantId: bigint | null, lotNo: string): Promise<PendingLotLookup> {
    const found = (plantId === null ? null : await this.prisma.lot.findFirst({ where: { plant_id: plantId, lot_no: lotNo }, select: { lot_id: true } }))
      ?? await this.prisma.lot.findFirst({ where: { lot_no: lotNo }, select: { lot_id: true }, orderBy: { lot_id: 'asc' } });
    if (found === null) return { lotNo, found: false, eligible: false };
    const facts = (await pendingLotFacts(this.prisma, [found.lot_id])).get(found.lot_id) as PendingLotFacts;
    const reason = pendingReasonOf(facts, plantId);
    const head = { lotId: Number(facts.lotId), lotNo: facts.lotNo, found: true };
    if (reason === 'OTHER_PLANT' || reason === 'NOT_INBOUND') return { ...head, eligible: false, reasonCode: reason };
    if (reason !== null) {
      return {
        ...head, eligible: false, reasonCode: reason, lot: pendingLotView(facts),
        ...(reason === 'ALREADY_PUT_AWAY' ? { putAway: (await this.putAwayPlaces([facts.lotId])).get(facts.lotId) } : {}),
        ...(reason === 'HAS_TASK' ? { putawayTaskIds: facts.pendingTaskIds.map(Number) } : {}),
      };
    }
    const designations = await designationsOf(this.prisma, { plantId: facts.plantId, itemId: facts.itemId, defective: facts.statusCode === 'DEFECTIVE' });
    return { ...head, eligible: true, lot: pendingLotView(facts), ...designations };
  }

  async locationCheck(plantId: bigint | null, lotId: number, locationCode: string, terminalWarehouseIds?: readonly bigint[]): Promise<LocationCheckView> {
    const facts = await this.pendingFacts(plantId, BigInt(lotId));
    const location = await loadVerdictLocation(this.prisma, { locationCode });
    const verdictCode = verdictOf(location, { plantId: facts.plantId, itemId: facts.itemId, defective: facts.statusCode === 'DEFECTIVE', terminalWarehouseIds });
    if (location === null) return { verdictCode, locationCode, message: VERDICT_MESSAGES[verdictCode], designationAddable: false };
    const path = (await locationPaths(this.prisma, [location.locationId])).get(location.locationId);
    return {
      verdictCode, locationId: Number(location.locationId), locationCode: location.locationCode, locationPath: path,
      warehouseId: Number(location.warehouseId), warehouseName: location.warehouseName, isDefectWarehouse: location.isDefect,
      message: VERDICT_MESSAGES[verdictCode], designationAddable: designationAddable(verdictCode, location),
    };
  }

  /** 적치 대기 LOT 의 판정 재료 — 아니면 404(없음)·409(이유 코드). */
  async pendingFacts(plantId: bigint | null, lotId: bigint): Promise<PendingLotFacts> {
    const { pending, refused } = await this.pendingLots(plantId, [lotId]);
    const refusal = refused.get(lotId);
    if (refusal !== undefined) throw refusal;
    return pending[0];
  }

  /** 여러 LOT 을 적치 대기인 것과 아닌 것(까닭)으로 가른다. 쓰기는 잠근 뒤 이것을 부른다. */
  async pendingLots(
    plantId: bigint | null, lotIds: readonly bigint[], db: PutawayDirectDb = this.prisma,
  ): Promise<{ pending: PendingLotFacts[]; refused: Map<bigint, HttpException> }> {
    const facts = await pendingLotFacts(db, lotIds, { supplier: false });
    const refused = new Map<bigint, HttpException>();
    const pending: PendingLotFacts[] = [];
    const reasons = new Map<bigint, PendingReason>();
    for (const lotId of lotIds) {
      const row = facts.get(lotId);
      const reason = row === undefined ? null : pendingReasonOf(row, plantId);
      if (row === undefined) refused.set(lotId, new NotFoundException('없는 LOT 입니다.'));
      else if (reason === null) pending.push(row);
      else reasons.set(lotId, reason);
    }
    const places = await this.putAwayPlaces([...reasons].filter(([, reason]) => reason === 'ALREADY_PUT_AWAY').map(([lotId]) => lotId), db);
    for (const [lotId, reason] of reasons) {
      const place = places.get(lotId);
      const message = place === undefined ? PENDING_REASON_MESSAGES[reason] : `${PENDING_REASON_MESSAGES[reason]} (${place.locationPath})`;
      refused.set(lotId, new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: reason, message }]));
    }
    return { pending, refused };
  }

  /** 이미 적치된 자리 — 살아 있는 마지막 입고 라인의 도착 위치, 지시로 적치를 끝냈으면 그 실제 위치. */
  private async putAwayPlaces(lotIds: readonly bigint[], db: PutawayDirectDb = this.prisma): Promise<Map<bigint, PutAwayPlace>> {
    if (lotIds.length === 0) return new Map();
    const lines = await db.goods_receipt_line.findMany({
      where: { lot_id: { in: [...lotIds] }, goods_receipt: { status_code: { in: ['POSTED', 'CANCEL_REQUESTED'] } } },
      orderBy: { goods_receipt_line_id: 'asc' },
      select: {
        lot_id: true, destination_location_id: true, putaway_mode_code: true,
        putaway_task: { where: { actual_location_id: { not: null } }, select: { actual_location_id: true }, take: 1 },
      },
    });
    const last = [...new Map(lines.map((line) => [line.lot_id, line])).values()]
      .map((line) => ({ ...line, locationId: line.putaway_task[0]?.actual_location_id ?? line.destination_location_id }));
    const locationIds = [...new Set(last.map((line) => line.locationId))];
    const locations = new Map((await db.location.findMany({
      where: { location_id: { in: locationIds } }, select: { location_id: true, location_code: true, warehouse: { select: { warehouse_name: true } } },
    })).map((row) => [row.location_id, row]));
    const paths = await locationPaths(db, locationIds);
    return new Map(last.flatMap((line) => {
      const location = locations.get(line.locationId);
      if (location === undefined) return [];
      return [[line.lot_id, {
        warehouseName: location.warehouse.warehouse_name, locationCode: location.location_code,
        locationPath: paths.get(line.locationId) ?? location.location_code,
        ...(line.putaway_mode_code === null ? {} : { putawayModeCode: line.putaway_mode_code }),
      }] as const];
    }));
  }
}

/** 모자란 자재 먼저, 그 안에서 날짜가 이른 순. 같으면 0 — 원래 순서가 남는다(정렬이 안정적이다). */
function compareDate(a: ItemShortage | undefined, b: ItemShortage | undefined): number {
  return (a?.shortageDate ?? '9999-12-31').localeCompare(b?.shortageDate ?? '9999-12-31');
}
