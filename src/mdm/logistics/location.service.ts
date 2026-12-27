import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { lockWarehouse, issueCode } from './location-code';
import { assertRestrictable } from './location-item.service';
import { assertArrivalRemains, closableBranch } from './location-closing';
import { assertKeptPlace, assertNoStock, assertParentEmpty, assertSentLevel, branchIds, levelUnder, parentError } from './location-hierarchy';
import { Editability, PUTAWAY_STAGING, ReferenceQuery, Referrer, aliasOf, countReferences, optional, referencePage, referenceWhere, referenceCountOf } from '../../common/master';

/**
 * 로케이션을 FK 로 가리키는 자리 전부다. `pg_constraint` 에서 뽑았고,
 * e2e 가 같은 질의로 다시 뽑아 대조한다(#116 과 같은 장치).
 */
export const LOCATION_REFERRERS: readonly Referrer[] = [
  ['inventory.inventory_adjustment_line', 'location_id'],
  ['inventory.inventory_balance', 'location_id'],
  ['inventory.inventory_count_line', 'location_id'],
  ['inventory.inventory_reservation', 'location_id'],
  ['inventory.inventory_transaction_line', 'from_location_id'],
  ['inventory.inventory_transaction_line', 'to_location_id'],
  ['inventory.stock_direct_registration', 'location_id'],
  ['logistics.goods_issue_line', 'source_location_id'],
  ['logistics.goods_receipt_line', 'destination_location_id'],
  ['logistics.inbound_receipt', 'dock_location_id'],
  ['logistics.material_issue_request', 'destination_location_id'],
  ['logistics.picking_line', 'location_id'],
  ['logistics.putaway_rule', 'location_id'],
  ['logistics.putaway_task', 'actual_location_id'],
  ['logistics.putaway_task', 'from_location_id'],
  ['logistics.putaway_task', 'recommended_location_id'],
  ['logistics.recycle_entry', 'destination_location_id'],
  ['logistics.shopfloor_receipt', 'destination_location_id'],
  ['logistics.shopfloor_receipt_line', 'putaway_location_id'],
  ['logistics.stock_transfer_line', 'from_location_id'],
  ['logistics.stock_transfer_line', 'to_location_id'],
  ['mdm.equipment', 'location_id'],
  ['mdm.location', 'parent_location_id'],
  ['mdm.location_item', 'location_id'],
  ['mdm.production_line', 'default_fg_location_id'],
  ['mdm.production_line', 'default_scrap_location_id'],
  ['mdm.terminal', 'location_id'],
  ['production.material_return', 'source_location_id'],
  // 반납 줄의 받은 위치(피처 019).
  ['production.material_return_line', 'destination_location_id'],
  ['production.operation_handover_line', 'destination_location_id'],
  ['production.operation_handover_line', 'source_location_id'],
  ['production.work_order', 'default_fg_location_id'],
  ['production.work_order', 'default_scrap_location_id'],
  ['production.work_order', 'in_process_location_id'],
  // 생산 창고 OQC 가 뺀 불량과 채운 제품의 위치.
  ['quality.lot_oqc_refill', 'source_location_id'],
  ['quality.lot_oqc_removal', 'location_id'],
  ['trace.lot_status_event', 'location_id'],
  // 생산 LOT 분리 기록(피처 013).
  ['trace.product_lot_split', 'location_id'],
];

/** 계약 `Location` 과 동형. */
interface LocationView {
  locationId: number;
  warehouseId: number;
  parentLocationId: number | null;
  locationCode: string;
  locationName: string;
  isActive: boolean;
  aliasName: string | null;
  locationLevelCode: string | null;
  isLeaf: boolean;
  systemRoleCode: string | null;
  /** 지정 품목이 있다(안내). 막는 것은 `itemRestricted` 다(피처 009). */
  hasItemRestriction: boolean;
  itemRestricted: boolean;
}

/** 계약 `LocationUpdate` — 이름과 별칭만 바꾼다. 상위·단계는 같은 값이면 받아 준다(화면이 저장된 값을 실어 보낸다). */
interface LocationWrite {
  locationName: string;
  aliasName?: unknown;
  parentLocationId?: number | null;
  locationLevelCode?: unknown;
  /** 「지정 품목만 받기」 — 보내지 않으면 그대로(피처 009 · FR-017c). */
  itemRestricted?: boolean;
}

/** 서버가 만든 위치에서 바뀌어 오면 막는 칸 — 별칭만 고친다(사용자 결정 2026-10-29). */
const SYSTEM_KEPT = ['locationName', 'parentLocationId', 'locationLevelCode'] as const;

export interface LocationQuery extends ReferenceQuery {
  /** locationCode 가 없으면 필수 — 코드는 모든 창고를 통틀어 유일해(#292) 스캔 한 건은 창고 없이 집힌다. */
  warehouseId?: number;
  locationCode?: string;
  parentLocationId?: number;
  locationLevelCode?: string;
  /** 그 품목을 지정 품목으로 둔 위치만 — 창고 없이 받는다(재고 직접 등록 자동 채움 · omf-all-around#376). */
  itemId?: number;
  /** 번호로 집은 위치들 — `byIds`. */
  locationIds?: number[];
  withAncestors?: boolean;
}

type LocationRow = Prisma.locationGetPayload<object>;

/** `isLeaf` 를 위해 켜진 하위 수를 함께 읽는다. */
const WITH_CHILDREN = {
  _count: { select: { child_locations: { where: { is_active: true } }, location_item: true } },
} satisfies Prisma.locationInclude;
type LocationWithChildren = Prisma.locationGetPayload<{ include: typeof WITH_CHILDREN }>;

export type LocationResult = {
  location: LocationView;
  editability: Editability;
  versionNo: number;
};

@Injectable()
export class LocationService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: LocationQuery, terminalPlantId?: bigint): Promise<PagedResponse<LocationView>> {
    if (query.locationIds !== undefined) return this.byIds(query.locationIds, query.withAncestors === true, terminalPlantId);
    // 「Location 은 창고를 고른 뒤에 본다」(G-8) — 코드 스캔 한 건만 창고 없이 받는다(#292).
    if (query.warehouseId === undefined && query.locationCode === undefined && query.itemId === undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'field', field: 'warehouseId', code: ERROR_CODE.REQUIRED, message: '창고를 고르세요 — 위치 코드로 한 건을 찾을 때만 창고 없이 받습니다.' },
      ]);
    }
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'location_code', name: 'location_name', alias: 'alias_name' }, {
      is_deleted: false,
      ...(query.warehouseId === undefined ? {} : { warehouse_id: query.warehouseId }),
      // 단말은 자기 공장 위치만 — 창고 없이 코드로 찾을 때 남의 공장 위치는 없는 코드와 같은 빈 목록이다(omf-all-around#468).
      ...(terminalPlantId === undefined ? {} : { warehouse: { plant_id: terminalPlantId } }),
      // 스캔한 코드로 한 건을 집는 자리라 정확 일치다. 부분 일치는 `q` 가 맡는다 —
      // 계약이 「q 로 받은 페이지를 화면이 걸러 쓰는 것으로는 성립하지 않는다」로 적었다.
      ...(query.locationCode === undefined ? {} : { location_code: query.locationCode }),
      // 수천 건인 창고를 구역 → 랙 → 층·셀 순으로 펼쳐 받는다.
      ...(query.parentLocationId === undefined ? {} : { parent_location_id: query.parentLocationId }),
      ...(query.locationLevelCode === undefined ? {} : { location_level_code: query.locationLevelCode }),
      ...(query.itemId === undefined ? {} : { location_item: { some: { item_id: query.itemId } } }),
    });
    const [rows, total] = await Promise.all([
      this.prisma.location.findMany({
        where,
        include: WITH_CHILDREN,
        orderBy: { location_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.location.count({ where }),
    ]);
    return pagedResponse(rows.map((row) => view(row, row._count.child_locations, row._count.location_item)), total, page);
  }

  /** 화면이 보이는 위치들의 이름을 한 번에(사용자 결정 2026-12-26). 단건처럼 중지·삭제된 위치도 낸다 — 지난 기록이 가리킨다. */
  private async byIds(locationIds: number[], withAncestors: boolean, terminalPlantId?: bigint): Promise<PagedResponse<LocationView>> {
    const ids = withAncestors ? await this.withAncestorIds(locationIds) : locationIds;
    const rows = await this.prisma.location.findMany({
      where: { location_id: { in: ids }, ...(terminalPlantId === undefined ? {} : { warehouse: { plant_id: terminalPlantId } }) },
      include: WITH_CHILDREN,
      orderBy: { location_code: 'asc' },
    });
    const items = rows.map((row) => view(row, row._count.child_locations, row._count.location_item));
    return { items, page: { page: 1, size: Math.max(items.length, 1), total: items.length } };
  }

  private async withAncestorIds(locationIds: number[]): Promise<bigint[]> {
    // UNION(ALL 아님) — 같은 상위를 한 번만 담고, 상위가 돌아도 끝난다.
    const rows = await this.prisma.$queryRaw<{ location_id: bigint }[]>`
      WITH RECURSIVE up AS (
        SELECT location_id, parent_location_id FROM mdm.location WHERE location_id = ANY(${locationIds.map(BigInt)}::bigint[])
        UNION
        SELECT p.location_id, p.parent_location_id FROM mdm.location p JOIN up ON p.location_id = up.parent_location_id
      )
      SELECT location_id FROM up`;
    return rows.map((row) => row.location_id);
  }

  async get(locationId: number): Promise<LocationResult> {
    const row: LocationWithChildren | null = await this.prisma.location.findUnique({
      where: { location_id: locationId },
      include: WITH_CHILDREN,
    });
    if (!row) throw new NotFoundException('없는 위치입니다.');

    const referenceCount = await countReferences(this.prisma, LOCATION_REFERRERS, row.location_id);
    return {
      location: view(row, row._count.child_locations, row._count.location_item),
      // 코드는 서버가 발행해 바꾸지 않는다(사용자 결정 2026-10-29).
      editability: {
        codeEditable: false,
        reason: row.system_role_code === null ? 'AUTO_ISSUED' : 'SYSTEM_OWNED',
        ...referenceCountOf(referenceCount),
      },
      versionNo: row.version_no,
    };
  }

  /** 코드는 서버가 발행한다 — 본문에 실려 와도 쓰지 않는다. */
  async create(input: LocationWrite & { warehouseId: number }): Promise<LocationView> {
    const aliasName = aliasOf(input.aliasName);
    const parentId = input.parentLocationId ?? null;
    if (parentId !== null) await this.assertParent(input.warehouseId, parentId, null);
    const level = await levelUnder(this.prisma, parentId);
    assertSentLevel(input.locationLevelCode, level);
    if (parentId !== null) await assertNoStock(this.prisma, parentId, 'parentLocationId');
    const parent = parentId === null ? null : await this.prisma.location.findUniqueOrThrow({
      where: { location_id: parentId },
      select: { location_code: true },
    });
    const row = await this.prisma.$transaction(async (tx) => {
      await lockWarehouse(tx, input.warehouseId);
      const code = await issueCode(
        tx, input.warehouseId, parent === null ? null : { locationId: parentId as number, locationCode: parent.location_code }, level,
      );
      return tx.location.create({
        data: {
          warehouse_id: input.warehouseId,
          parent_location_id: parentId,
          location_level_code: level,
          location_code: code,
          location_name: input.locationName,
          ...optional('alias_name', aliasName),
        },
      });
    });
    return view(row, 0, 0);
  }

  async update(
    locationId: number,
    version: number,
    input: LocationWrite,
  ): Promise<LocationResult> {
    const aliasName = aliasOf(input.aliasName);
    const current = await this.prisma.location.findUnique({ where: { location_id: locationId } });
    if (!current) throw new NotFoundException('없는 위치입니다.');
    if (current.system_role_code !== null) return this.updateAlias(current, version, input, aliasName);
    assertKeptPlace(current, input);
    if (input.itemRestricted === true && !current.item_restricted) {
      const items = await this.prisma.location_item.findMany({ where: { location_id: locationId }, select: { item_id: true } });
      await assertRestrictable(this.prisma, current.location_id, items.map((row) => row.item_id), 'itemRestricted');
    }

    const updated = await this.prisma.location.updateMany({
      // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
      where: { location_id: locationId, version_no: version, is_deleted: false },
      data: {
        location_name: input.locationName,
        ...optional('alias_name', aliasName),
        ...(input.itemRestricted === undefined ? {} : { item_restricted: input.itemRestricted }),
        version_no: { increment: 1 },
      },
    });
    await this.assertExists(locationId, updated.count);
    return this.get(locationId);
  }

  /** 서버가 만든 위치 — 코드·이름은 서버가 정한 값이라 별칭만 고친다. 다른 칸이 바뀌어 오면 무시하지 않고 막는다. */
  private async updateAlias(
    current: LocationRow, version: number, input: LocationWrite, aliasName: string | null | undefined,
  ): Promise<LocationResult> {
    const stored = view(current, 0, 0);
    const errors = SYSTEM_KEPT.filter((key) => input[key] !== undefined && input[key] !== stored[key]).map(
      (key): ErrorItem => ({
        scope: 'field', field: key, code: ERROR_CODE.STATE_LOCKED, message: '서버가 만든 위치는 별칭만 고칠 수 있습니다.',
      }),
    );
    // 시스템 자리(적치 대기·창고 전체)는 어떤 품목이든 받는다 — 「지정 품목만 받기」를 켤 수 없다(FR-017c).
    if (input.itemRestricted === true) {
      errors.push({ scope: 'field', field: 'itemRestricted', code: ERROR_CODE.STATE_LOCKED, message: '서버가 만든 자리는 「지정 품목만 받기」를 켤 수 없습니다.' });
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    const locationId = Number(current.location_id);
    const updated = await this.prisma.location.updateMany({
      where: { location_id: locationId, version_no: version, is_deleted: false },
      data: { ...optional('alias_name', aliasName), version_no: { increment: 1 } },
    });
    await this.assertExists(locationId, updated.count);
    return this.get(locationId);
  }

  /**
   * 그 위치와 밑의 위치를 함께 끄고 켠다(사용자 결정 2026-10-29 — 화면은 구역·랙 단위로 끈다). 끌 때 막는 경우는
   * `location-closing.ts` 다 — 꺼진 위치의 재고는 위치 이동으로도 꺼내지 못한다. 잠금 토큰(version)은 누른 위치의 것이다.
   */
  async setActive(locationId: number, version: number, isActive: boolean): Promise<LocationResult> {
    if (!isActive) await this.assertNotStaging(locationId);
    if (isActive) await assertParentEmpty(this.prisma, locationId);
    await this.prisma.$transaction(async (tx) => {
      const branch = isActive ? await branchIds(tx, locationId) : await closableBranch(tx, locationId);
      const updated = await tx.location.updateMany({
        where: { location_id: locationId, version_no: version, is_deleted: false },
        data: { is_active: isActive, version_no: { increment: 1 } },
      });
      await this.assertExists(locationId, updated.count);
      await tx.location.updateMany({
        where: { location_id: { in: branch.filter((id) => id !== BigInt(locationId)) }, is_active: !isActive, is_deleted: false },
        data: { is_active: isActive, version_no: { increment: 1 } },
      });
      if (!isActive) await assertArrivalRemains(tx, locationId);
    });
    return this.get(locationId);
  }

  /**
   * 상위 위치를 검사한다. 물리 제약이 **하나도 없는** 자리다 —
   * `ck_department_parent` 같은 것조차 없어 자기 자신을 상위로 둘 수도 있다.
   *
   * 창고가 같아야 한다는 것은 계약에 없다. 서버가 정했다 — 목록이 창고 단위로만
   * 열리므로(`warehouseId` 필수) 다른 창고의 자식은 어느 화면에서도 안 보인다.
   */
  private async assertParent(
    warehouseId: number,
    parentId: number,
    selfId: number | null,
  ): Promise<void> {
    if (selfId !== null && parentId === selfId) {
      throw parentError('자기 자신을 상위로 둘 수 없습니다.');
    }

    const seen = new Set<number>(selfId === null ? [] : [selfId]);
    let current: number | null = parentId;
    while (current !== null) {
      if (seen.has(current)) {
        throw parentError('상위 위치로 지정하면 위치 계층에 순환이 생깁니다.');
      }
      seen.add(current);

      const row: { warehouse_id: bigint; parent_location_id: bigint | null; is_active: boolean; is_deleted: boolean } | null =
        await this.prisma.location.findUnique({
          where: { location_id: current },
          select: { warehouse_id: true, parent_location_id: true, is_active: true, is_deleted: true },
        });
      if (row === null || row.is_deleted) throw parentError('없는 위치입니다.');
      if (Number(row.warehouse_id) !== warehouseId) throw parentError('다른 창고의 위치입니다.');
      if (current === parentId && !row.is_active) throw parentError('사용 중지된 위치 밑에는 위치를 둘 수 없습니다.');

      current = row.parent_location_id === null ? null : Number(row.parent_location_id);
    }
  }

  /** 적치 대기 자리는 입고 기본 위치다 — 끄면 그 창고의 입고 기본값이 빈다. 「창고 전체」는 사람이 끈다. */
  private async assertNotStaging(locationId: number): Promise<void> {
    const row = await this.prisma.location.findUnique({
      where: { location_id: locationId },
      select: { system_role_code: true },
    });
    if (row?.system_role_code !== PUTAWAY_STAGING) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      { scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '적치 대기 자리는 끌 수 없습니다.' },
    ]);
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(locationId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.location.findUnique({
      where: { location_id: locationId },
      select: { is_deleted: true },
    });
    if (!exists || exists.is_deleted) throw new NotFoundException('없는 위치입니다.');
    assertUpdated(0);
  }
}

function view(row: LocationRow, activeChildren: number, restrictedItems: number): LocationView {
  return {
    locationId: Number(row.location_id),
    warehouseId: Number(row.warehouse_id),
    parentLocationId: row.parent_location_id === null ? null : Number(row.parent_location_id),
    locationCode: row.location_code,
    locationName: row.location_name,
    isActive: row.is_active,
    aliasName: row.alias_name,
    locationLevelCode: row.location_level_code,
    isLeaf: activeChildren === 0,
    systemRoleCode: row.system_role_code,
    hasItemRestriction: restrictedItems > 0,
    itemRestricted: row.item_restricted,
  };
}
