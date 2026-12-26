import { HttpStatus, Injectable } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { BalanceView, InventoryBalanceService } from '../balance/inventory-balance.service';
import { LocationPlace, locationPlaces, searchPlaces } from './location-places';
import { LocationStockZoneList, stockZones } from './location-stock-zones';

export interface LocationStockQuery {
  warehouseId: number;
  stock?: 'ALL' | 'STOCKED' | 'EMPTY';
  scopeLocationId?: number; unzoned?: boolean | string;
  qualityStatusCode?: string;
  q?: string;
  page?: number; size?: number;
}

/** 계약 `LocationStock` — 빈 위치는 `stock` 이 null 이다. */
type LocationStockView = Omit<LocationPlace, 'path'> & { stock: BalanceView | null };

export interface LocationStockResponse extends PagedResponse<LocationStockView> {
  summary: { locationCount: number; lotCount: number };
}

@Injectable()
export class LocationStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly balances: InventoryBalanceService,
  ) {}

  async list(query: LocationStockQuery, plantId: bigint): Promise<LocationStockResponse> {
    const page = pageRequest(query);
    const all = await locationPlaces(this.prisma, query.warehouseId);
    const places = searchPlaces(await this.inScope(all, query), query.q);
    const rows = await this.rowsOf(places, query, plantId);
    return {
      ...pagedResponse(rows.slice(page.skip, page.skip + page.take), rows.length, page),
      summary: {
        locationCount: new Set(rows.map((row) => row.location.locationId)).size,
        lotCount: new Set(rows.flatMap((row) => row.stock?.lotId ?? [])).size,
      },
    };
  }

  /** 범위를 고르는 구역 · 랙과 위치 수 — 목록과 같은 위치 · 같은 검색이라 고른 수와 목록이 어긋나지 않는다. */
  async zones(query: Pick<LocationStockQuery, 'warehouseId' | 'q'>): Promise<LocationStockZoneList> {
    return stockZones(searchPlaces(await locationPlaces(this.prisma, query.warehouseId), query.q));
  }

  private async inScope(places: LocationPlace[], query: LocationStockQuery): Promise<LocationPlace[]> {
    const unzoned = query.unzoned === true || query.unzoned === 'true';
    const scope = query.scopeLocationId;
    if (scope === undefined) return unzoned ? places.filter((place) => place.zone === null) : places;
    if (unzoned) throw badScope('구역과 「구역 없음」을 함께 고를 수 없습니다.');
    const owned = await this.prisma.location.count({ where: { location_id: scope, warehouse_id: query.warehouseId, is_deleted: false } });
    if (owned === 0) throw badScope('이 창고의 위치가 아닙니다.');
    return places.filter((place) => place.path.has(scope));
  }

  private async rowsOf(places: LocationPlace[], query: LocationStockQuery, plantId: bigint): Promise<LocationStockView[]> {
    const choice = query.stock ?? 'ALL';
    const [stocks, stocked] = await Promise.all([
      choice === 'EMPTY' ? [] : this.balances.arrivedByLocation({ plantId, warehouseId: query.warehouseId, qualityStatusCode: query.qualityStatusCode }),
      choice === 'STOCKED' ? new Set<number>() : this.stockedLocations(query.warehouseId),
    ]);
    const byLocation = new Map<number | null, BalanceView[]>();
    for (const stock of stocks) {
      const same = byLocation.get(stock.locationId) ?? [];
      if (same.push(stock) === 1) byLocation.set(stock.locationId, same);
    }
    return places.flatMap(({ path: _path, ...place }): LocationStockView[] => {
      const found = byLocation.get(place.location.locationId);
      if (found !== undefined) return found.map((stock) => ({ ...place, stock }));
      // 다른 품질의 재고만 있는 위치는 빈 위치가 아니다(사용자 승인 2026-12-26).
      return choice === 'STOCKED' || stocked.has(place.location.locationId) ? [] : [{ ...place, stock: null }];
    });
  }

  /** 도착한 재고가 있는 위치 — 품질을 가리지 않는다. */
  private async stockedLocations(warehouseId: number): Promise<Set<number>> {
    const rows = await this.prisma.inventory_balance.findMany({
      where: { warehouse_id: warehouseId, on_hand_qty: { not: 0 }, inventory_status_code: { not: 'IN_TRANSIT' } },
      distinct: ['location_id'],
      select: { location_id: true },
    });
    return new Set(rows.map((row) => Number(row.location_id)));
  }
}

function badScope(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field: 'scopeLocationId', code: ERROR_CODE.INVALID, message }]);
}
