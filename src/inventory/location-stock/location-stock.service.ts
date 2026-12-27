import { Injectable } from '@nestjs/common';

import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { BalanceView, InventoryBalanceService } from '../balance/inventory-balance.service';
import { LocationPlace, locationPlaces, PlaceScope, placesInScope, searchPlaces } from './location-places';
import { LocationStockZoneList, stockZones } from './location-stock-zones';

export interface LocationStockQuery extends PlaceScope {
  stock?: 'ALL' | 'STOCKED' | 'EMPTY';
  qualityStatusCode?: string;
  q?: string;
  page?: number; size?: number;
}

/** 계약 `LocationStock` — 빈 위치는 `stock` 이 null 이다. */
type LocationStockView = Omit<LocationPlace, 'path' | 'isActive'> & { stock: BalanceView | null };

export interface LocationStockResponse extends PagedResponse<LocationStockView> {
  summary: { locationCount: number; lotCount: number };
}

/** 계약 `StockedLocations`. */
export interface StockedLocations { locationIds: number[]; inTransitLocationIds: number[] }

@Injectable()
export class LocationStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly balances: InventoryBalanceService,
  ) {}

  async list(query: LocationStockQuery, plantId: bigint): Promise<LocationStockResponse> {
    const page = pageRequest(query);
    const all = await locationPlaces(this.prisma, query.warehouseId);
    const places = searchPlaces(await placesInScope(this.prisma, all, query), query.q);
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

  private async rowsOf(places: LocationPlace[], query: LocationStockQuery, plantId: bigint): Promise<LocationStockView[]> {
    const choice = query.stock ?? 'ALL';
    const [stocks, stocked] = await Promise.all([
      choice === 'EMPTY' ? [] : this.balances.arrivedByLocation({ plantId, warehouseId: query.warehouseId, qualityStatusCode: query.qualityStatusCode }),
      choice === 'STOCKED' ? new Set<number>() : this.stockedLocations(query.warehouseId).then((found) => new Set(found.locationIds)),
    ]);
    const byLocation = new Map<number | null, BalanceView[]>();
    for (const stock of stocks) {
      const same = byLocation.get(stock.locationId) ?? [];
      if (same.push(stock) === 1) byLocation.set(stock.locationId, same);
    }
    return places.flatMap(({ path: _path, isActive: _isActive, ...place }): LocationStockView[] => {
      const found = byLocation.get(place.location.locationId);
      if (found !== undefined) return found.map((stock) => ({ ...place, stock }));
      // 다른 품질의 재고만 있는 위치는 빈 위치가 아니다(사용자 승인 2026-12-26).
      return choice === 'STOCKED' || stocked.has(place.location.locationId) ? [] : [{ ...place, stock: null }];
    });
  }

  /** 도착한 재고가 있는 위치와 이동 중 재고가 있는 위치 — 품질을 가리지 않는다. */
  async stockedLocations(warehouseId: number): Promise<StockedLocations> {
    const [row] = await this.prisma.$queryRaw<{ arrived: bigint[] | null; in_transit: bigint[] | null }[]>`
      SELECT array_agg(s.location_id ORDER BY s.location_id) FILTER (WHERE s.arrived) AS arrived,
             array_agg(s.location_id ORDER BY s.location_id) FILTER (WHERE s.in_transit) AS in_transit
        FROM (SELECT b.location_id, bool_or(b.inventory_status_code <> 'IN_TRANSIT') AS arrived,
                     bool_or(b.inventory_status_code = 'IN_TRANSIT') AS in_transit
                FROM inventory.inventory_balance b
               WHERE b.warehouse_id = ${BigInt(warehouseId)} AND b.on_hand_qty <> 0
               GROUP BY b.location_id) s`;
    return { locationIds: (row.arrived ?? []).map(Number), inTransitLocationIds: (row.in_transit ?? []).map(Number) };
  }
}
