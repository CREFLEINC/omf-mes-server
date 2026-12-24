import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import {
  Editability,
  ReferenceQuery,
  Referrer,
  assertCodeValues,
  countReferences,
  optionalText,
  referencePage,
  referenceWhere,
} from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 공정 마스터는 **MES 정본**이다 — ERP 에서 오지 않는다(REQ-PR-0026). 관리 화면은
 * `W-06-01` 《공정 마스터》 탭(6d03a44 · 사용자 확정 2026-09-03).
 *
 * 참조처는 전부 `process_id` FK 라 «셀 수 있다» — code_value 처럼 NOT_COUNTABLE 로
 * 잠그는 갈래가 아니다(계약 `GET /mdm/processes/{processId}`).
 */
/** 공정 목록 조건 — 마스터 공통 조건에 사용 여부(`isActive`) · 공정 유형(`processTypeCode`)을 더한다(omf-all-around#231). */
export interface ProcessQuery extends ReferenceQuery {
  plantId?: number;
  isActive?: boolean;
  processTypeCode?: string;
}

export const PROCESS_REFERRERS: readonly Referrer[] = [
  ['app.operation_policy', 'process_id'],
  ['inventory.stock_direct_registration', 'source_process_id'],
  ['logistics.subcontract_order', 'process_id'],
  ['maintenance.collection_channel', 'process_id'],
  ['mdm.equipment', 'process_id'],
  ['mdm.item_resource_map', 'process_id'],
  ['mdm.terminal_process', 'process_id'],
  ['mdm.worker_qualification', 'process_id'],
  ['planning.bom_component', 'actual_use_process_id'],
  ['planning.routing_operation', 'process_id'],
  ['production.material_consumption', 'actual_use_process_id'],
  ['production.repair_execution', 'repair_process_id'],
  ['quality.cause_code', 'process_id'],
  ['quality.concession', 'allowed_process_id'],
  ['quality.defect_code', 'process_id'],
  ['quality.defect_code_process', 'process_id'],
  ['quality.defect_record', 'detection_process_id'],
  ['quality.defect_record', 'occurrence_process_id'],
  ['quality.inspection_plan', 'process_id'],
  ['quality.inspection_request_manual', 'process_id'],
];

/** 계약 `Process` 와 동형. */
interface ProcessView {
  processId: number;
  plantId: number;
  processCode: string;
  processName: string;
  nameVi: string | null;
  processTypeCode: string;
  materialReadyRequired: boolean;
  isActive: boolean;
}

/** 계약 `ProcessCreate`·`ProcessUpdate` — 같은 칸. `isActive` 는 받지 않는다. */
export interface ProcessWrite {
  plantId: number;
  processCode: string;
  processName: string;
  /** 생략 = 유지(등록은 비움), null·빈 글 = 비움. */
  nameVi?: string | null;
  materialReadyRequired?: boolean;
  processTypeCode: string;
}

type ProcessRow = Prisma.processGetPayload<object>;

/** 계약 `ProcessRoutingUsage` — 이 공정을 쓰는 라우팅(폐기 Rev 제외)의 건수와 예시. */
export interface ProcessRoutingUsage {
  routingCount: number;
  examples: { routingId: number; routingCode: string; routingVersion: number; itemCode: string; statusCode: string }[];
}

export type ProcessResult = {
  process: ProcessView;
  editability: Editability;
  routingUsage: ProcessRoutingUsage;
  versionNo: number;
};

/** 폐기된 Rev 는 다시 쓰이지 않아 「쓰는 라우팅」에서 뺀다 — 작성 중·확정 Rev 만 센다. */
const OBSOLETE_ROUTING = 'OBSOLETE';
const ROUTING_USAGE_EXAMPLES = 3;

@Injectable()
export class ProcessService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ProcessQuery): Promise<PagedResponse<ProcessView>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'process_code', name: 'process_name' });
    // 사용 여부 라벨(omf-all-around#231) — 주면 그 값만. `includeInactive` 의 기본(쓰는 것만)보다 앞선다.
    if (query.isActive !== undefined) where.is_active = query.isActive;
    if (query.processTypeCode) where.process_type_code = query.processTypeCode;
    if (query.plantId !== undefined) where.plant_id = query.plantId;
    const [rows, total] = await Promise.all([
      this.prisma.process.findMany({
        where,
        orderBy: { process_code: 'asc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.process.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }

  async get(processId: number): Promise<ProcessResult> {
    const row = await this.prisma.process.findUnique({ where: { process_id: processId } });
    if (!row) throw new NotFoundException('없는 공정입니다.');

    // 어디서든 사용 가능한 단말(omf-all-around#402)이 모든 공정에 채워 둔 구성 줄은 참조로 세지 않는다 —
    // 세면 그런 단말이 하나만 있어도 모든 공정의 코드가 잠긴다.
    const automatic = await this.prisma.terminal_process.count({
      where: { process_id: row.process_id, terminal: { is_any_process: true } },
    });
    const referenceCount =
      (await countReferences(this.prisma, PROCESS_REFERRERS, row.process_id)) - automatic;
    return {
      process: view(row),
      editability: {
        codeEditable: referenceCount === 0,
        reason: referenceCount === 0 ? 'EDITABLE' : 'REFERENCED',
        referenceCount,
      },
      routingUsage: await this.routingUsage(row.process_id),
      versionNo: row.version_no,
    };
  }

  /**
   * 사용 중지 확인 창이 「이 공정을 쓰는 라우팅이 N건」을 보이는 근거. 참조 건수(`editability`)는 단말·설비 등 다른 참조까지
   * 세어 라우팅 건수로 쓸 수 없다. 중지는 막지 않는다 — 경고는 화면 몫이다.
   */
  private async routingUsage(processId: bigint): Promise<ProcessRoutingUsage> {
    const where: Prisma.routingWhereInput = {
      status_code: { not: OBSOLETE_ROUTING },
      routing_operation: { some: { process_id: processId } },
    };
    const [routingCount, rows] = await Promise.all([
      this.prisma.routing.count({ where }),
      this.prisma.routing.findMany({
        where,
        orderBy: [{ routing_code: 'asc' }, { routing_version: 'asc' }],
        take: ROUTING_USAGE_EXAMPLES,
        select: { routing_id: true, routing_code: true, routing_version: true, status_code: true, item: { select: { item_code: true } } },
      }),
    ]);
    return {
      routingCount,
      examples: rows.map((row) => ({
        routingId: Number(row.routing_id),
        routingCode: row.routing_code,
        routingVersion: row.routing_version,
        itemCode: row.item.item_code,
        statusCode: row.status_code,
      })),
    };
  }

  async create(input: ProcessWrite): Promise<ProcessView> {
    await this.assertProcessType(input.processTypeCode);
    await this.assertPlant(input.plantId);
    await this.assertCodeFree(input.plantId, input.processCode, null);
    return view(
      await this.prisma.process.create({
        data: {
          plant_id: input.plantId,
          process_code: input.processCode,
          process_name: input.processName,
          process_type_code: input.processTypeCode,
          material_ready_required: input.materialReadyRequired,
          ...optionalText('name_vi', input.nameVi),
        },
      }),
    );
  }

  async update(processId: number, version: number, input: ProcessWrite): Promise<ProcessResult> {
    await this.assertProcessType(input.processTypeCode);
    const current = await this.get(processId);

    // 공유계약 B-4 — 참조가 있으면 코드·공장을 못 바꾼다. 「업무 규칙 위반은 409 가 아니라 400」(계약).
    // 공장을 옮기면 그 공정을 건 설비·단말이 남의 공장 공정을 쥔다(사용자 결정 2026-12-16).
    const moved = input.plantId !== current.process.plantId;
    const locked = (['processCode', 'plantId'] as const).filter((name) =>
      name === 'plantId' ? moved : input.processCode !== current.process.processCode,
    );
    if (locked.length > 0 && !current.editability.codeEditable) {
      throw new ContractException(
        HttpStatus.BAD_REQUEST,
        locked.map((name) => ({
          scope: 'field' as const,
          field: name,
          code: ERROR_CODE.STATE_LOCKED,
          message: `이 공정을 가리키는 행이 ${current.editability.referenceCount}건 있어 ${name === 'plantId' ? '공장' : '코드'}을 바꿀 수 없습니다.`,
        })),
      );
    }
    if (moved) await this.assertPlant(input.plantId);
    if (locked.length > 0) await this.assertCodeFree(input.plantId, input.processCode, processId);

    const updated = await this.prisma.process.updateMany({
      // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
      where: { process_id: processId, version_no: version },
      data: {
        plant_id: input.plantId,
        process_code: input.processCode,
        process_name: input.processName,
        process_type_code: input.processTypeCode,
        material_ready_required: input.materialReadyRequired,
        ...optionalText('name_vi', input.nameVi),
        version_no: { increment: 1 },
      },
    });
    assertUpdated(updated.count);
    return this.get(processId);
  }

  /** 중지는 «앞으로 새 라인에서 고를 수 없다»는 뜻이다 — 이미 확정된 Routing 은 영향받지 않는다(계약). */
  async setActive(processId: number, version: number, isActive: boolean): Promise<ProcessResult> {
    const updated = await this.prisma.process.updateMany({
      where: { process_id: processId, version_no: version },
      data: { is_active: isActive, version_no: { increment: 1 } },
    });
    await this.assertExists(processId, updated.count);
    return this.get(processId);
  }

  private assertProcessType(processTypeCode: string): Promise<void> {
    return assertCodeValues(this.prisma, [
      { field: 'processTypeCode', value: processTypeCode, groupCode: 'PROCESS_TYPE' },
    ]);
  }

  private async assertPlant(plantId: number): Promise<void> {
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { plant_id: true } });
    if (plant !== null) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      { scope: 'field', field: 'plantId', code: ERROR_CODE.INVALID, message: '없는 공장입니다.' },
    ]);
  }

  /** `process_code` 는 공장 안에서 유일 — 두 공장이 같은 코드(예: IQC)를 쓴다(사용자 결정 2026-12-16). 「중복이면 400」(계약). */
  private async assertCodeFree(plantId: number, processCode: string, self: number | null): Promise<void> {
    const taken = await this.prisma.process.findUnique({
      where: { plant_id_process_code: { plant_id: plantId, process_code: processCode } },
      select: { process_id: true },
    });
    if (!taken || (self !== null && Number(taken.process_id) === self)) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'processCode',
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['plantId', 'processCode'],
        message: '이 공장에 이미 있는 공정 코드입니다.',
      },
    ]);
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(processId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.process.findUnique({
      where: { process_id: processId },
      select: { process_id: true },
    });
    if (!exists) throw new NotFoundException('없는 공정입니다.');
    assertUpdated(0);
  }
}

function view(row: ProcessRow): ProcessView {
  return {
    processId: Number(row.process_id),
    plantId: Number(row.plant_id),
    processCode: row.process_code,
    processName: row.process_name,
    nameVi: row.name_vi,
    processTypeCode: row.process_type_code,
    materialReadyRequired: row.material_ready_required,
    isActive: row.is_active,
  };
}
