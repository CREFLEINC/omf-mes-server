import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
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

export interface ItemProductionLineCreate {
  plantId: number;
  itemId: number;
  productionLineId: number;
  isDefault?: boolean;
  priorityNo?: number;
  remarks?: string | null;
}

/** 생략 = 유지. 공장·품목은 못 바꾼다 — 다른 품목이면 새로 등록한다. */
export interface ItemProductionLineUpdate {
  productionLineId?: number;
  isDefault?: boolean;
  priorityNo?: number;
  isActive?: boolean;
  remarks?: string | null;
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

const NOT_FOUND = '없는 품목-라인 연결입니다.';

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

  async get(id: number): Promise<{ itemProductionLine: ItemProductionLineView; versionNo: number }> {
    const row = await this.prisma.item_production_line.findUnique({ where: { item_production_line_id: id }, include: INCLUDE });
    if (!row) throw new NotFoundException(NOT_FOUND);
    return { itemProductionLine: view(row), versionNo: row.version_no };
  }

  async create(input: ItemProductionLineCreate, appUserId: number | undefined): Promise<ItemProductionLineView> {
    const plantId = BigInt(input.plantId);
    const itemId = BigInt(input.itemId);
    await this.assertTarget(plantId, BigInt(input.productionLineId), itemId);
    const id = await this.prisma.$transaction(async (tx) => {
      if (input.isDefault === true) await demoteDefault(tx, plantId, itemId, null);
      const created = await tx.item_production_line.create({
        data: {
          plant_id: plantId,
          item_id: itemId,
          production_line_id: input.productionLineId,
          is_default: input.isDefault ?? false,
          priority_no: input.priorityNo ?? 100,
          remarks: input.remarks ?? null,
          created_by: appUserId ?? null,
          updated_by: appUserId ?? null,
        },
        select: { item_production_line_id: true },
      });
      return created.item_production_line_id;
    }).catch(rethrowDuplicate);
    return (await this.get(Number(id))).itemProductionLine;
  }

  async update(
    id: number,
    version: number,
    input: ItemProductionLineUpdate,
    appUserId: number | undefined,
  ): Promise<{ itemProductionLine: ItemProductionLineView; versionNo: number }> {
    const current = await this.prisma.item_production_line.findUnique({ where: { item_production_line_id: id } });
    if (!current) throw new NotFoundException(NOT_FOUND);
    if (input.productionLineId !== undefined) await this.assertTarget(current.plant_id, BigInt(input.productionLineId), null);
    const becomesDefault = (input.isDefault ?? current.is_default) && (input.isActive ?? current.is_active);

    await this.prisma.$transaction(async (tx) => {
      if (becomesDefault) await demoteDefault(tx, current.plant_id, current.item_id, current.item_production_line_id);
      const updated = await tx.item_production_line.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { item_production_line_id: id, version_no: version },
        data: {
          ...(input.productionLineId === undefined ? {} : { production_line_id: input.productionLineId }),
          ...(input.isDefault === undefined ? {} : { is_default: input.isDefault }),
          ...(input.priorityNo === undefined ? {} : { priority_no: input.priorityNo }),
          ...(input.isActive === undefined ? {} : { is_active: input.isActive }),
          ...(input.remarks === undefined ? {} : { remarks: input.remarks }),
          updated_by: appUserId ?? null,
          version_no: { increment: 1 },
        },
      });
      assertUpdated(updated.count);
    }).catch(rethrowDuplicate);
    return this.get(id);
  }

  /** 라인은 그 공장의 것이어야 한다 — 다른 공장 라인으로 W/O 라인이 정해지면 단말·위치가 공장을 넘는다. */
  private async assertTarget(plantId: bigint, lineId: bigint, itemId: bigint | null): Promise<void> {
    const [line, item] = await Promise.all([
      this.prisma.production_line.findUnique({ where: { production_line_id: lineId }, select: { plant_id: true } }),
      itemId === null ? true : this.prisma.item.findUnique({ where: { item_id: itemId }, select: { item_id: true } }),
    ]);
    const errors: ErrorItem[] = [];
    if (!item) errors.push(fieldError('itemId', '없는 품목입니다.'));
    if (line?.plant_id !== plantId) errors.push(fieldError('productionLineId', '이 공장의 생산라인이 아닙니다.'));
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  }
}

/**
 * 기본은 공장·품목마다 하나다 — 새 기본을 세우기 전에 앞 기본을 내린다.
 * ⛔ 같은 공장·품목을 먼저 잠근다. 두 요청이 동시에 기본을 세우면 서로 상대가 막 넣은 행을 못 봐 둘 다 내릴 것이 없고,
 *    부분 유일 인덱스 위반이 「같은 연결이 있다」로 잘못 보인다(`item-resource-map` 과 같은 자리).
 */
export async function demoteDefault(tx: Prisma.TransactionClient, plantId: bigint, itemId: bigint, exceptId: bigint | null): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`item_production_line:${plantId}:${itemId}`}))`;
  await tx.item_production_line.updateMany({
    where: {
      plant_id: plantId,
      item_id: itemId,
      is_default: true,
      ...(exceptId === null ? {} : { item_production_line_id: { not: exceptId } }),
    },
    data: { is_default: false, version_no: { increment: 1 } },
  });
}

export function rethrowDuplicate(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    throw new ContractException(HttpStatus.BAD_REQUEST, [{
      scope: 'screen',
      code: ERROR_CODE.UNIQUE_VIOLATION,
      message: '이 품목은 이미 이 생산라인에 연결되어 있습니다.',
      uniqueScope: ['plantId', 'itemId', 'productionLineId'],
    }]);
  }
  throw error;
}

function fieldError(field: string, message: string): ErrorItem {
  return { scope: 'field', field, code: ERROR_CODE.INVALID, message };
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
