import { LocationPlace, PlaceName } from './location-places';

/** 계약 `LocationStockZone`. */
interface ZoneCount {
  zone: PlaceName;
  locationCount: number;
  racks: { rack: PlaceName; locationCount: number }[];
}

export interface LocationStockZoneList {
  locationCount: number;
  unzonedCount: number;
  items: ZoneCount[];
}

/** 위치를 구역 · 랙마다 센다. 위치가 이미 구역 → 랙 순이라 처음 나온 순서가 곧 코드 순서다. */
export function stockZones(places: LocationPlace[]): LocationStockZoneList {
  const zones = new Map<number, ZoneCount>();
  for (const { zone, rack } of places) {
    if (zone === null) continue;
    const found = zones.get(zone.locationId) ?? { zone, locationCount: 0, racks: [] };
    zones.set(zone.locationId, found);
    found.locationCount += 1;
    if (rack === null) continue;
    const last = found.racks.at(-1);
    if (last?.rack.locationId === rack.locationId) last.locationCount += 1;
    else found.racks.push({ rack, locationCount: 1 });
  }
  return { locationCount: places.length, unzonedCount: places.filter((place) => place.zone === null).length, items: [...zones.values()] };
}
