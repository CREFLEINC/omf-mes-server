import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `ItemProductionLine` 과 동형. 라인별 품목 목록이 품목·라인을 따로 풀지 않게 이름을 함께 싣는다. */
export interface ItemProductionLineView {
  itemProductionLineId: number;
  plantId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  productionLineId: number;
  lineCode: string;
  lineName: string;
  nameVi: string | null;
  isDefault: boolean;
  priorityNo: number;
  isActive: boolean;
  remarks: string | null;
  versionNo: number;
}

export interface ItemProductionLineQuery {
  plantId?: number;
  productionLineId?: number;
  itemId?: number;
  includeInactive?: boolean;
  page?: number;
  size?: number;
}

const INCLUDE = {
  item: { select: { item_code: true, item_name: true } },
  production_line: { select: { line_code: true, line_name: true, name_vi: true } },
} as const;

type LinkRow = Prisma.item_production_lineGetPayload<{ include: typeof INCLUDE }>;

@Injectable()
export class ItemProductionLineService {
  constructor(private readonly prisma: PrismaService) {}

  /** 기본이 먼저, 그다음 우선순위 — 라인 자동 지정이 읽는 순서와 같다. */
  async list(query: ItemProductionLineQuery): Promise<PagedResponse<ItemProductionLineView>> {
    const page = pageRequest(query);
    const where: Prisma.item_production_lineWhereInput = {
      ...(query.plantId === undefined ? {} : { plant_id: query.plantId }),
      ...(query.productionLineId === undefined ? {} : { production_line_id: query.productionLineId }),
      ...(query.itemId === undefined ? {} : { item_id: query.itemId }),
      ...(query.includeInactive ? {} : { is_active: true }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.item_production_line.findMany({
        where,
        include: INCLUDE,
        orderBy: [{ is_default: 'desc' }, { priority_no: 'asc' }, { item_production_line_id: 'asc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.item_production_line.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }
}

function view(row: LinkRow): ItemProductionLineView {
  return {
    itemProductionLineId: Number(row.item_production_line_id),
    plantId: Number(row.plant_id),
    itemId: Number(row.item_id),
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    productionLineId: Number(row.production_line_id),
    lineCode: row.production_line.line_code,
    lineName: row.production_line.line_name,
    nameVi: row.production_line.name_vi,
    isDefault: row.is_default,
    priorityNo: row.priority_no,
    isActive: row.is_active,
    remarks: row.remarks,
    versionNo: row.version_no,
  };
}
