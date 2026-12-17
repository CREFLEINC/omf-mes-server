import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { ReferenceQuery, assertCodeValues, assertNotBlank, referencePage, referenceWhere } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';

export const XRF_ELEMENT_GROUP = 'XRF_ELEMENT';

export interface XrfMaterialLimitInput {
  elementCode: string;
  upperLimitPpm: number;
}

export interface XrfMaterialWrite {
  materialCode: string;
  materialName: string;
  nameVi?: string | null;
  limits: XrfMaterialLimitInput[];
}

export interface XrfMaterialView {
  xrfMaterialId: number;
  materialCode: string;
  materialName: string;
  nameVi: string | null;
  isActive: boolean;
  limits: { elementCode: string; upperLimitPpm: number }[];
}

const WITH_LIMITS = { xrf_material_limit: true } satisfies Prisma.xrf_materialInclude;
type MaterialRow = Prisma.xrf_materialGetPayload<{ include: typeof WITH_LIMITS }>;

/** XRF 재질(한도 묶음) — 화면 `W-06-27`(사용자 결정 2026-12-17). 한도는 전사 공통이다. */
@Injectable()
export class XrfMaterialService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ReferenceQuery): Promise<PagedResponse<XrfMaterialView>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'material_code', name: 'material_name' });
    const [rows, total, order] = await Promise.all([
      this.prisma.xrf_material.findMany({ where, include: WITH_LIMITS, orderBy: { material_code: 'asc' }, skip: page.skip, take: page.take }),
      this.prisma.xrf_material.count({ where }),
      this.elementOrder(),
    ]);
    return pagedResponse(rows.map((row) => view(row, order)), total, page);
  }

  async get(xrfMaterialId: number): Promise<{ xrfMaterial: XrfMaterialView; versionNo: number }> {
    const row = await this.prisma.xrf_material.findUnique({ where: { xrf_material_id: xrfMaterialId }, include: WITH_LIMITS });
    if (row === null) throw new NotFoundException('없는 XRF 재질입니다.');
    return { xrfMaterial: view(row, await this.elementOrder()), versionNo: row.version_no };
  }

  async create(input: XrfMaterialWrite, appUserId: number | undefined): Promise<XrfMaterialView> {
    await this.assertWritable(input, null);
    const created = await this.prisma.xrf_material.create({
      data: {
        material_code: input.materialCode.trim(),
        material_name: input.materialName.trim(),
        name_vi: input.nameVi ?? null,
        created_by: appUserId ?? null,
        updated_by: appUserId ?? null,
        xrf_material_limit: { create: limitRows(input.limits) },
      },
    });
    return (await this.get(Number(created.xrf_material_id))).xrfMaterial;
  }

  async update(
    xrfMaterialId: number,
    version: number,
    input: XrfMaterialWrite,
    appUserId: number | undefined,
  ): Promise<{ xrfMaterial: XrfMaterialView; versionNo: number }> {
    await this.assertWritable(input, xrfMaterialId);
    const count = await this.prisma.$transaction(async (tx) => {
      const result = await tx.xrf_material.updateMany({
        where: { xrf_material_id: xrfMaterialId, version_no: version },
        data: {
          material_code: input.materialCode.trim(),
          material_name: input.materialName.trim(),
          ...(input.nameVi === undefined ? {} : { name_vi: input.nameVi }),
          updated_by: appUserId ?? null,
          updated_at: new Date(),
          version_no: { increment: 1 },
        },
      });
      if (result.count === 0) return 0;
      await tx.xrf_material_limit.deleteMany({ where: { xrf_material_id: xrfMaterialId } });
      await tx.xrf_material_limit.createMany({
        data: limitRows(input.limits).map((row) => ({ ...row, xrf_material_id: xrfMaterialId })),
      });
      return result.count;
    });
    await this.assertExists(xrfMaterialId, count);
    return this.get(xrfMaterialId);
  }

  async setActive(
    xrfMaterialId: number,
    version: number,
    isActive: boolean,
    appUserId: number | undefined,
  ): Promise<{ xrfMaterial: XrfMaterialView; versionNo: number }> {
    const result = await this.prisma.xrf_material.updateMany({
      where: { xrf_material_id: xrfMaterialId, version_no: version },
      data: { is_active: isActive, updated_by: appUserId ?? null, updated_at: new Date(), version_no: { increment: 1 } },
    });
    await this.assertExists(xrfMaterialId, result.count);
    return this.get(xrfMaterialId);
  }

  private async assertWritable(input: XrfMaterialWrite, self: number | null): Promise<void> {
    assertNotBlank([
      ['materialCode', input.materialCode],
      ['materialName', input.materialName],
    ]);
    assertLimitShape(input.limits);
    await assertCodeValues(
      this.prisma,
      input.limits.map((limit, index) => ({ field: `limits[${index}].elementCode`, value: limit.elementCode, groupCode: XRF_ELEMENT_GROUP })),
    );
    const taken = await this.prisma.xrf_material.findUnique({
      where: { material_code: input.materialCode.trim() },
      select: { xrf_material_id: true },
    });
    if (taken === null || Number(taken.xrf_material_id) === self) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'materialCode',
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['materialCode'],
        message: '이미 있는 XRF 재질 코드입니다.',
      },
    ]);
  }

  /** 원소는 공통코드 표시 순서로 내린다 — 화면 원소 표의 줄 순서다. */
  private async elementOrder(): Promise<Map<string, number>> {
    const rows = await this.prisma.code_value.findMany({
      where: { code_group: { group_code: XRF_ELEMENT_GROUP } },
      select: { code: true, display_order: true },
    });
    return new Map(rows.map((row) => [row.code, row.display_order ?? Number.MAX_SAFE_INTEGER]));
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 404 와 409 가 갈린다. */
  private async assertExists(xrfMaterialId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.xrf_material.findUnique({ where: { xrf_material_id: xrfMaterialId }, select: { xrf_material_id: true } });
    if (exists === null) throw new NotFoundException('없는 XRF 재질입니다.');
    assertUpdated(0);
  }
}

/** 같은 원소 두 번은 400 이다 — 표의 유일 제약이 500 으로 터지기 전에 막는다. 0줄은 계약(minItems)이 막는다. */
export function assertLimitShape(limits: readonly XrfMaterialLimitInput[]): void {
  const seen = new Set<string>();
  const errors: ErrorItem[] = [];
  limits.forEach((limit, index) => {
    if (seen.has(limit.elementCode)) {
      errors.push({ scope: 'field', field: `limits[${index}].elementCode`, code: ERROR_CODE.INVALID, message: '같은 원소가 두 번 들어 있습니다.' });
    }
    seen.add(limit.elementCode);
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function limitRows(limits: readonly XrfMaterialLimitInput[]): { element_code: string; upper_limit_ppm: number }[] {
  return limits.map((limit) => ({ element_code: limit.elementCode, upper_limit_ppm: limit.upperLimitPpm }));
}

function view(row: MaterialRow, order: Map<string, number>): XrfMaterialView {
  const rank = (code: string) => order.get(code) ?? Number.MAX_SAFE_INTEGER;
  return {
    xrfMaterialId: Number(row.xrf_material_id),
    materialCode: row.material_code,
    materialName: row.material_name,
    nameVi: row.name_vi,
    isActive: row.is_active,
    limits: [...row.xrf_material_limit]
      .sort((a, b) => rank(a.element_code) - rank(b.element_code) || a.element_code.localeCompare(b.element_code))
      .map((limit) => ({ elementCode: limit.element_code, upperLimitPpm: Number(limit.upper_limit_ppm) })),
  };
}
