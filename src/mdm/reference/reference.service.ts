import { Injectable } from '@nestjs/common';

import { PagedResponse, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { ReferenceQuery, filter, referencePage, referenceWhere } from '../../common/master';
import { SHIFT_INCLUDE, shiftView } from '../shift/shift.service';
import { shiftsForProcessTypesWhere } from '../shift/shift-process-type';

/**
 * 조회 전용 기준정보 7종. 계약이 이들에 **403 을 선언하지 않았다** — 다른 화면이
 * 선택 목록으로 쓰는 참조 자료라 권한으로 가르지 않는다(요구서 §3 정정 2026-09-01 —
 * 「공통코드에서 오는 선택지는 API 호출이다」).
 *
 * 필드 이름은 계약의 `x-source-column` 을 그대로 따른다 — 지어낸 매핑이 없다.
 */
@Injectable()
export class ReferenceService {
  constructor(private readonly prisma: PrismaService) {}

  async uoms(query: ReferenceQuery): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'uom_code', name: 'uom_name' });
    const [rows, total] = await Promise.all([
      this.prisma.uom.findMany({ where, orderBy: { uom_code: 'asc' }, skip: page.skip, take: page.take }),
      this.prisma.uom.count({ where }),
    ]);

    return pagedResponse(
      rows.map((row) => ({
        uomId: Number(row.uom_id),
        uomCode: row.uom_code,
        uomName: row.uom_name,
        decimalScale: row.decimal_scale,
        isActive: row.is_active,
      })),
      total,
      page,
    );
  }

  async legalEntities(query: ReferenceQuery): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(query, {
      code: 'legal_entity_code',
      name: 'legal_entity_name',
    });
    const [rows, total] = await Promise.all([
      this.prisma.legal_entity.findMany({
        where,
        orderBy: { legal_entity_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.legal_entity.count({ where }),
    ]);

    return pagedResponse(
      rows.map((row) => ({
        legalEntityId: Number(row.legal_entity_id),
        legalEntityCode: row.legal_entity_code,
        legalEntityName: row.legal_entity_name,
        countryCode: row.country_code,
        timezoneCode: row.timezone_code,
        isActive: row.is_active,
      })),
      total,
      page,
    );
  }

  async businessUnits(
    query: ReferenceQuery & { legalEntityId?: number },
  ): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(
      query,
      { code: 'business_unit_code', name: 'business_unit_name' },
      filter('legal_entity_id', query.legalEntityId),
    );
    const [rows, total] = await Promise.all([
      this.prisma.business_unit.findMany({
        where,
        orderBy: { business_unit_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.business_unit.count({ where }),
    ]);

    return pagedResponse(
      rows.map((row) => ({
        businessUnitId: Number(row.business_unit_id),
        legalEntityId: Number(row.legal_entity_id),
        businessUnitCode: row.business_unit_code,
        businessUnitName: row.business_unit_name,
        isActive: row.is_active,
      })),
      total,
      page,
    );
  }

  async plants(
    query: ReferenceQuery & { legalEntityId?: number; businessUnitId?: number },
  ): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'plant_code', name: 'plant_name' }, {
      ...filter('legal_entity_id', query.legalEntityId),
      ...filter('business_unit_id', query.businessUnitId),
    });
    const [rows, total] = await Promise.all([
      this.prisma.plant.findMany({
        where,
        orderBy: { plant_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.plant.count({ where }),
    ]);

    return pagedResponse(
      rows.map((row) => ({
        plantId: Number(row.plant_id),
        legalEntityId: Number(row.legal_entity_id),
        // 계약이 nullable 로 선언했다 — null 을 그대로 낸다.
        businessUnitId: row.business_unit_id === null ? null : Number(row.business_unit_id),
        plantCode: row.plant_code,
        plantName: row.plant_name,
        timezoneCode: row.timezone_code,
        isActive: row.is_active,
      })),
      total,
      page,
    );
  }

  async productionLines(
    query: ReferenceQuery & { plantId?: number },
  ): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(
      query,
      { code: 'line_code', name: 'line_name' },
      filter('plant_id', query.plantId),
    );
    const [rows, total] = await Promise.all([
      this.prisma.production_line.findMany({
        where,
        orderBy: { line_code: 'asc' },
        include: { department: { select: { department_name: true } } },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.production_line.count({ where }),
    ]);

    return pagedResponse(
      rows.map((row) => ({
        productionLineId: Number(row.production_line_id),
        plantId: Number(row.plant_id),
        parentLineId: row.parent_line_id === null ? null : Number(row.parent_line_id),
        lineCode: row.line_code,
        lineName: row.line_name,
        nameVi: row.name_vi,
        lineTypeCode: row.line_type_code,
        isActive: row.is_active,
        // 4M 이 라인을 고를 때 W/O 기본 위치를 이 값으로 채운다.
        defaultFgLocationId: row.default_fg_location_id === null ? null : Number(row.default_fg_location_id),
        defaultScrapLocationId: row.default_scrap_location_id === null ? null : Number(row.default_scrap_location_id),
        departmentId: row.department_id === null ? null : Number(row.department_id),
        departmentName: row.department?.department_name ?? null,
        expectedStopPct: row.expected_stop_pct?.toNumber() ?? null,
      })),
      total,
      page,
    );
  }

  /**
   * `processTypeCode`(쉼표로 여럿)를 주면 그 공정 유형에 쓰는 교대만 — 유형 교대가 있는 공장은 그것만, 없는 공장은 공통 교대(사용자 결정 2026-12-16).
   * POP 단말은 정책이 단말 공정들의 유형을 채운다(`terminal-mdm-read-scope.ts`).
   */
  async shifts(query: ReferenceQuery & { plantId?: number; processTypeCode?: string }): Promise<PagedResponse<unknown>> {
    const page = referencePage(query);
    const where = referenceWhere(
      query,
      { code: 'shift_code', name: 'shift_name' },
      {
        ...filter('plant_id', query.plantId),
        AND: [shiftsForProcessTypesWhere(codeList(query.processTypeCode))],
      },
    );
    const [rows, total] = await Promise.all([
      this.prisma.shift.findMany({
        where,
        include: SHIFT_INCLUDE,
        orderBy: { shift_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.shift.count({ where }),
    ]);

    return pagedResponse(rows.map(shiftView), total, page);
  }
}

function codeList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((code) => code.trim()).filter((code) => code !== '');
}
