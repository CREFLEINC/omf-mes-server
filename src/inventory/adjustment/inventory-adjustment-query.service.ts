import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { filter } from '../../common/master';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { codeList } from '../count/inventory-count-query.service';
import {
  InventoryAdjustmentDetail,
  InventoryAdjustmentLineView,
  InventoryAdjustmentView,
  inventoryAdjustmentLineView,
  inventoryAdjustmentView,
} from './inventory-adjustment-view';

export interface InventoryAdjustmentQuery {
  inventoryCountId?: unknown;
  statusCode?: string;
  reasonCode?: string;
  adjustedAtFrom?: string;
  adjustedAtTo?: string;
  itemTypeCode?: string[] | string;
  warehouseId?: unknown;
  locationId?: unknown;
  itemId?: unknown;
  lotId?: unknown;
  page?: unknown;
  size?: unknown;
}

/** 범위는 DB 에 적지 않는다(omf-all-around#375 결정 12-02) — 담긴 품목의 유형으로 가른다. 섞인 옛 조정은 두 메뉴에 다 보인다. */
const itemTypeWhere = (codes: string[] | undefined): Prisma.inventory_adjustmentWhereInput =>
  codes === undefined
    ? {}
    : { inventory_adjustment_line: { some: { item: { item_type_code: { in: codes } } } } };

/**
 * 현황 관리 상세 박스의 조정 이력(omf-all-around#394) — 한 라인이 주어진 축을 «모두» 맞춰야 한다.
 * ⛔ 축마다 `some` 을 따로 걸지 않는다 — 라인 1 의 위치와 라인 2 의 품목이 짝지어져 다른 재고의 전표가 섞인다.
 */
interface LineAxes {
  warehouseId?: number;
  locationId?: number;
  itemId?: number;
  lotId?: number;
}
const lineAxesWhere = (axes: LineAxes): Prisma.inventory_adjustmentWhereInput => {
  const line: Prisma.inventory_adjustment_lineWhereInput = {
    ...(axes.locationId === undefined ? {} : { location_id: BigInt(axes.locationId) }),
    ...(axes.itemId === undefined ? {} : { item_id: BigInt(axes.itemId) }),
    ...(axes.lotId === undefined ? {} : { lot_id: BigInt(axes.lotId) }),
    ...(axes.warehouseId === undefined ? {} : { location: { warehouse_id: BigInt(axes.warehouseId) } }),
  };
  return Object.keys(line).length === 0 ? {} : { inventory_adjustment_line: { some: line } };
};

/** 조회 3건. 화면은 `W-01-12` 가 소유한다(등록·치환·상신·전기는 다른 PR). */
@Injectable()
export class InventoryAdjustmentQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InventoryAdjustmentQuery): Promise<PagedResponse<InventoryAdjustmentView>> {
    const page = pageRequest({ page: number(query.page), size: number(query.size) });
    const inventoryCountId = numeric('inventoryCountId', query.inventoryCountId);
    const axes: LineAxes = {
      warehouseId: numeric('warehouseId', query.warehouseId),
      locationId: numeric('locationId', query.locationId),
      itemId: numeric('itemId', query.itemId),
      lotId: numeric('lotId', query.lotId),
    };

    const where: Prisma.inventory_adjustmentWhereInput = {
      ...filter('inventory_count_id', inventoryCountId),
      ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
      // 헤더 사유만 본다 — 라인 사유로는 안 번진다(I-14.md §1-2).
      ...(query.reasonCode === undefined ? {} : { reason_code: query.reasonCode }),
      ...adjustedAtWhere(query.adjustedAtFrom, query.adjustedAtTo),
      // 품목유형과 재고 축은 «다른» 라인이어도 된다 — 범위(메뉴)와 대상(고른 재고)은 따로 묻는 질문이다.
      AND: [itemTypeWhere(codeList(query.itemTypeCode)), lineAxesWhere(axes)],
    };

    const [rows, total] = await Promise.all([
      this.prisma.inventory_adjustment.findMany({
        where,
        // 계약 침묵 — `adjusted_at` 은 미전기 전표가 NULL 이라 정렬축으로 못 쓴다(I-14.md §1-2).
        orderBy: [{ created_at: 'desc' }, { inventory_adjustment_id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.inventory_adjustment.count({ where }),
    ]);
    return pagedResponse(rows.map(inventoryAdjustmentView), total, page);
  }

  /** 없으면 404 다(계약 선언). */
  async get(
    inventoryAdjustmentId: number,
  ): Promise<{ detail: InventoryAdjustmentDetail; versionNo: number }> {
    const row = await this.prisma.inventory_adjustment.findUnique({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
    });
    if (!row) throw new NotFoundException('없는 재고 조정입니다.');
    return {
      detail: {
        inventoryAdjustment: inventoryAdjustmentView(row),
        lines: await this.linesOf(inventoryAdjustmentId),
      },
      versionNo: row.version_no,
    };
  }

  /** 계약 미선언이나 404 를 낸다(I-4.md §6-4 — I-2 R-1·I-3 과 같은 판정). */
  async lines(inventoryAdjustmentId: number): Promise<InventoryAdjustmentLineView[]> {
    const exists = await this.prisma.inventory_adjustment.findUnique({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      select: { inventory_adjustment_id: true },
    });
    if (!exists) throw new NotFoundException('없는 재고 조정입니다.');
    return this.linesOf(inventoryAdjustmentId);
  }

  private async linesOf(inventoryAdjustmentId: number): Promise<InventoryAdjustmentLineView[]> {
    const rows = await this.prisma.inventory_adjustment_line.findMany({
      where: { inventory_adjustment_id: inventoryAdjustmentId },
      orderBy: { line_no: 'asc' },
    });
    return rows.map(inventoryAdjustmentLineView);
  }
}

/**
 * `adjusted_at` 은 `timestamptz` 다 — 조정 헤더에 공장 축이 없어 로컬 하루 경계를 못 푼다.
 * **UTC 경계**로 자른다(출고 `issuedAtWhere` 복제 · CLAUDE.md 날짜 타임존 캐스팅 금지).
 */
function adjustedAtWhere(from?: string, to?: string): Prisma.inventory_adjustmentWhereInput {
  if (from === undefined && to === undefined) return {};
  const start = from === undefined ? undefined : new Date(`${from}T00:00:00.000Z`);
  const end = to === undefined ? undefined : new Date(`${to}T00:00:00.000Z`);
  if (end) end.setUTCDate(end.getUTCDate() + 1);
  return {
    adjusted_at: {
      ...(start === undefined ? {} : { gte: start }),
      ...(end === undefined ? {} : { lt: end }),
    },
  };
}

/** 숫자 축에 글자가 섞이면 400 이다 — 그냥 넘기면 Prisma 검증 오류가 500 으로 샌다
 *  (출고 목록 선례 · 계약은 400 미선언 · I-4.md R-9 ⓒ). */
function numeric(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw one(field(name, ERROR_CODE.INVALID, '숫자여야 합니다.'));
}

function number(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
