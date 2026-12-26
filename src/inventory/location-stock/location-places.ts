import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { LOCATION_LEVELS } from '../../mdm/logistics/location-hierarchy';

/** 계약 `LocationStockPlace`. */
export interface PlaceName {
  locationId: number;
  locationCode: string;
  locationName: string;
  aliasName: string | null;
}

/** 맨 아래 위치 하나와 그 위치가 속한 구역 · 랙 · 단. */
export interface LocationPlace {
  location: PlaceName;
  zone: PlaceName | null;
  rack: PlaceName | null;
  level: string | null;
  isActive: boolean;
  /** 구역부터 자신까지 — 범위(`scopeLocationId`)가 이 안에 있으면 그 위치다. */
  path: ReadonlySet<number>;
}

export type LocationUsage = 'ACTIVE' | 'INACTIVE' | 'ALL';

type Level = (typeof LOCATION_LEVELS)[number];
interface Node extends PlaceName { parentId: number | null; levelCode: string | null; active: boolean }

const SHELF_NUMBER = /-L0*(\d+)$/u;

/** 창고의 «맨 아래» 위치를 계약이 정한 순서(구역 없음 → 구역 → 랙 → 단 → 위치)로 편다. */
export async function locationPlaces(
  prisma: Pick<Prisma.TransactionClient, 'location'>, warehouseId: number, usage: LocationUsage = 'ACTIVE',
): Promise<LocationPlace[]> {
  const rows = await prisma.location.findMany({
    where: { warehouse_id: warehouseId, is_deleted: false },
    select: { location_id: true, parent_location_id: true, location_code: true, location_name: true, alias_name: true, location_level_code: true, is_active: true },
  });
  const nodes = rows.map((row): Node => ({
    locationId: Number(row.location_id), locationCode: row.location_code, locationName: row.location_name, aliasName: row.alias_name,
    parentId: row.parent_location_id === null ? null : Number(row.parent_location_id), levelCode: row.location_level_code, active: row.is_active,
  }));
  const byId = new Map(nodes.map((node) => [node.locationId, node]));
  // 사용 중인 것만 볼 때는 하위가 모두 사용 중지면 맨 아래다 — 위치 목록의 `isLeaf` 와 같은 기준이다. 사용 중지한 위치도 함께 볼 때는 그 하위가 목록에 나오므로 맨 아래가 아니다.
  const parents = new Set(nodes.filter((node) => node.active || usage !== 'ACTIVE').map((node) => node.parentId));
  return nodes
    .filter((node) => (usage === 'ALL' || node.active === (usage === 'ACTIVE')) && !parents.has(node.locationId))
    .map((node) => placeOf(byId, node))
    .sort(byPlace);
}

function placeOf(byId: ReadonlyMap<number, Node>, leaf: Node): LocationPlace {
  const path = [leaf];
  for (let up = leaf.parentId; up !== null && path.length < LOCATION_LEVELS.length;) {
    const parent = byId.get(up);
    if (parent === undefined) break;
    path.unshift(parent);
    up = parent.parentId;
  }
  // 단계 칸이 빈 옛 위치는 놓인 깊이로 본다.
  const at = (level: Level): Node | undefined => path.find((node, index) => (node.levelCode ?? LOCATION_LEVELS[index]) === level);
  const above = (level: Level): PlaceName | null => {
    const node = at(level);
    return node === undefined || node === leaf ? null : nameOf(node);
  };
  return {
    location: nameOf(leaf), zone: above('ZONE'), rack: above('RACK'), level: shelfOf(at('LEVEL')), isActive: leaf.active,
    path: new Set(path.map((node) => node.locationId)),
  };
}

function shelfOf(node: Node | undefined): string | null {
  if (node === undefined) return null;
  return SHELF_NUMBER.exec(node.locationCode)?.[1] ?? labelOf(node);
}

const nameOf = ({ locationId, locationCode, locationName, aliasName }: Node): PlaceName => ({ locationId, locationCode, locationName, aliasName });

/** 현장이 부르는 이름 — 별칭, 없으면 이름, 그것도 없으면 코드. */
const labelOf = (place: PlaceName): string => place.aliasName?.trim() || place.locationName.trim() || place.locationCode;

/** 번호는 숫자로 견주고, 없는 쪽(구역 · 랙 · 단이 없는 위치)이 앞이다. */
function compare(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null || b == null) return Number(a != null) - Number(b != null);
  return a.localeCompare(b, 'en', { numeric: true });
}

function byPlace(a: LocationPlace, b: LocationPlace): number {
  return (
    compare(a.zone?.locationCode, b.zone?.locationCode) ||
    compare(a.rack?.locationCode, b.rack?.locationCode) ||
    compare(a.level, b.level) ||
    compare(a.location.locationCode, b.location.locationCode)
  );
}

export interface PlaceScope { warehouseId: number; scopeLocationId?: number; unzoned?: boolean | string }

/** 구역 · 랙 · 「구역 없음」으로 좁힌다. */
export async function placesInScope(prisma: Pick<Prisma.TransactionClient, 'location'>, places: LocationPlace[], query: PlaceScope): Promise<LocationPlace[]> {
  const unzoned = query.unzoned === true || query.unzoned === 'true';
  const scope = query.scopeLocationId;
  if (scope === undefined) return unzoned ? places.filter((place) => place.zone === null) : places;
  if (unzoned) throw badScope('구역과 「구역 없음」을 함께 고를 수 없습니다.');
  const owned = await prisma.location.count({ where: { location_id: scope, warehouse_id: query.warehouseId, is_deleted: false } });
  if (owned === 0) throw badScope('이 창고의 위치가 아닙니다.');
  return places.filter((place) => place.path.has(scope));
}

function badScope(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field: 'scopeLocationId', code: ERROR_CODE.INVALID, message }]);
}

/** 위치 검색 — 코드가 정확히 같은 위치가 있으면 그 위치만, 없으면 낱말이 모두 별칭(이름) 또는 코드에 든 위치. */
export function searchPlaces(places: LocationPlace[], q: string | undefined): LocationPlace[] {
  const text = q?.trim() ?? '';
  if (text === '') return places;
  const exact = places.filter(({ location }) => location.locationCode.toUpperCase() === text.toUpperCase());
  if (exact.length > 0) return exact;
  const words = plain(text).split(/\s+/u);
  return places.filter(({ location }) => {
    const texts = [labelOf(location), location.locationCode].map((value) => plain(value).replace(/\s+/gu, ''));
    return words.every((word) => texts.some((value) => value.includes(word)));
  });
}

/** 베트남어 성조를 떼고 소문자로 — 한글은 NFC 로 되돌려 그대로 둔다. */
function plain(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().replace(/đ/gu, 'd');
}
