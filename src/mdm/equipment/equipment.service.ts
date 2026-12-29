import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
import { assertProcessInPlant } from '../process/process-plant';
import { Editability, ReferenceQuery, Referrer, assertCodeValues, countReferences, givenCode, nextPlantCode, optional, optionalText, referencePage, referenceWhere, toDateString, referenceCountOf, referenceEditability } from '../../common/master';

/** 설비를 FK 로 가리키는 자리 전부 — 스물두 곳이다. e2e 가 `pg_constraint` 로 대조한다. */
export const EQUIPMENT_REFERRERS: readonly Referrer[] = [
  ['maintenance.breakdown', 'equipment_id'],
  ['maintenance.collection_channel', 'equipment_id'],
  ['maintenance.collection_channel_observation', 'equipment_id'],
  ['maintenance.equipment_downtime', 'equipment_id'],
  ['maintenance.equipment_inspection', 'equipment_id'],
  ['maintenance.maintenance_order', 'equipment_id'],
  ['maintenance.maintenance_result', 'equipment_id'],
  ['maintenance.planned_stop', 'equipment_id'],
  ['maintenance.tool_usage', 'equipment_id'],
  ['mdm.equipment_group_member', 'equipment_id'],
  ['mdm.equipment_inspection_item_assignment', 'equipment_id'],
  ['mdm.item_resource_map', 'equipment_id'],
  ['mdm.spare_part_equipment', 'equipment_id'],
  ['mdm.terminal', 'equipment_id'],
  ['production.material_purge', 'equipment_id'],
  ['production.precheck_decision', 'equipment_id'],
  ['production.production_result', 'equipment_id'],
  ['production.work_order', 'planned_equipment_id'],
  ['production.work_order_resource_assignment', 'equipment_id'],
  ['production.work_session', 'equipment_id'],
  ['quality.defect_record', 'equipment_id'],
  ['quality.equipment_calibration', 'equipment_id'],
  ['quality.inspection_item_spec', 'default_inspection_equipment_id'],
  ['quality.inspection_measurement', 'inspection_equipment_id'],
];

/** 자산 폐기는 사용 중지와 «다른 축»이다 — 공유계약 `B-16`. */
const STATUS_COLUMN = 'mdm.equipment.status_code';
const DISPOSED = 'DISPOSED';

/** 톤수(형체력)를 갖는 유일한 유형(사용자 결정 2026-12-29). */
const INJECTION_MOLDING = 'INJECTION_MOLDING';

/** 계약 `Equipment` 와 동형. */
interface EquipmentView {
  equipmentId: number;
  plantId: number;
  equipmentCode: string;
  equipmentName: string;
  nameVi: string | null;
  equipmentTypeCode: string;
  locationId: number | null;
  processId: number | null;
  productionLineId: number | null;
  statusCode: string;
  calibrationRequired: boolean;
  lastCalibrationDate: string | null;
  calibrationDueDate: string | null;
  isActive: boolean;
  calibrationCycleTypeCode: string | null;
  calibrationCycleInterval: number | null;
  precisionValue: number | null;
  precisionUomId: number | null;
  tonnage: number | null;
  modelName: string | null;
}

/** 계약 `EquipmentHierarchy` — 「공장 > 상위 그룹 > 하위 그룹 > 설비」의 재료. */
interface Hierarchy {
  plantName: string;
  groupNames: string[];
  equipmentName: string;
  groupAssigned: boolean;
}

export interface EquipmentWrite {
  equipmentCode?: string;
  equipmentName: string;
  /** 생략 = 유지(등록은 비움), null·빈 글 = 비움. */
  nameVi?: string | null;
  equipmentTypeCode: string;
  productionLineId?: number | null;
  processId?: number | null;
  calibrationRequired: boolean;
  calibrationCycleTypeCode?: string | null;
  calibrationCycleInterval?: number | null;
  precisionValue?: number | null;
  precisionUomId?: number | null;
  /** 사출기만. 생략 = 유지(등록은 비움), null = 비움. */
  tonnage?: number | null;
  /** 생략 = 유지(등록은 비움), null·빈 글 = 비움. */
  modelName?: string | null;
}

export interface EquipmentCreate extends Omit<EquipmentWrite, 'equipmentCode'> {
  plantId: number;
  /** 비우면 서버가 `EQ-{SEQ4}` 로 매긴다 — `nextPlantCode`. */
  equipmentCode?: string | null;
}

export interface EquipmentQuery extends ReferenceQuery {
  plantId?: number;
  processId?: number;
  productionLineId?: number;
  /** 계약 `type: array` · `explode: false` — 계약 검증기가 쉼표를 나눠 배열로 넘긴다. */
  equipmentTypeCode?: string[];
  calibrationRequired?: boolean;
  statusCode?: string;
}

/** 라벨 발행 이력을 세는 축 — `app.document_issue_log` 의 다형 대상 쌍. */
const LABEL_TARGET_TYPE = 'EQUIPMENT';
const LABEL_DOCUMENT_TYPE = 'EQUIPMENT_LABEL';

type EquipmentRow = Prisma.equipmentGetPayload<object>;

export type EquipmentResult = {
  equipment: EquipmentView;
  editability: Editability;
  hierarchy: Hierarchy;
  versionNo: number;
};

@Injectable()
export class EquipmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
  ) {}

  async list(query: EquipmentQuery): Promise<PagedResponse<EquipmentView>> {
    const page = referencePage(query);
    const where = referenceWhere(query, { code: 'equipment_code', name: 'equipment_name' }, {
      ...optional('plant_id', query.plantId),
      ...optional('process_id', query.processId),
      ...optional('production_line_id', query.productionLineId),
      ...optional('equipment_type_code', query.equipmentTypeCode && { in: query.equipmentTypeCode }),
      ...optional('calibration_required', query.calibrationRequired),
      ...optional('status_code', query.statusCode),
    });
    const [rows, total] = await Promise.all([
      this.prisma.equipment.findMany({
        where,
        // 코드는 공장 안에서만 유일하다(uq_equipment) — 공장을 앞세운다.
        orderBy: [{ plant_id: 'asc' }, { equipment_code: 'asc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.equipment.count({ where }),
    ]);
    return pagedResponse(rows.map(view), total, page);
  }

  async get(equipmentId: number): Promise<EquipmentResult> {
    const row = await this.prisma.equipment.findUnique({ where: { equipment_id: equipmentId } });
    if (!row) throw new NotFoundException('없는 설비입니다.');

    const [referenceCount, labelIssueCount, hierarchy] = await Promise.all([
      countReferences(this.prisma, EQUIPMENT_REFERRERS, row.equipment_id),
      this.labelIssueCount(row.equipment_id),
      this.hierarchy(row),
    ]);
    return {
      equipment: view(row),
      // 라벨이 먼저다 — QR 에 든 코드가 현장에 붙어 있으면 참조가 0이어도 잠근다(사용자 결정 2026-12-26 · 금형과 같다).
      editability: labelIssueCount > 0
        ? { codeEditable: false, reason: 'LABEL_ISSUED', ...referenceCountOf(referenceCount) }
        : referenceEditability(referenceCount),
      hierarchy,
      versionNo: row.version_no,
    };
  }

  async create(input: EquipmentCreate): Promise<EquipmentView> {
    await this.assertWritable(input);
    await assertProcessInPlant(this.prisma, input.processId, input.plantId);
    return view(
      await this.prisma.$transaction(async (tx) =>
        tx.equipment.create({
          data: {
            plant_id: input.plantId,
            equipment_code: givenCode(input.equipmentCode) ?? (await nextPlantCode(tx, 'EQ', input.plantId)),
            equipment_name: input.equipmentName,
            equipment_type_code: input.equipmentTypeCode,
            calibration_required: input.calibrationRequired,
            // 새 설비는 운용 중이다 — 폐기는 `:dispose` 로만 간다(B-16).
            status_code: 'IN_SERVICE',
            ...optionalText('name_vi', input.nameVi),
            ...optional('production_line_id', input.productionLineId),
            ...optional('process_id', input.processId),
            ...optional('calibration_cycle_type_code', input.calibrationCycleTypeCode),
            ...optional('calibration_cycle_interval', input.calibrationCycleInterval),
            ...optional('precision_value', input.precisionValue),
            ...optional('precision_uom_id', input.precisionUomId),
            ...optional('tonnage', input.tonnage),
            ...optionalText('model_name', input.modelName),
          },
        }),
      ),
    );
  }

  async update(
    equipmentId: number,
    version: number,
    input: EquipmentWrite,
  ): Promise<EquipmentResult> {
    await this.assertWritable(input);
    const plantId = await this.assertNotDisposed(equipmentId);
    await assertProcessInPlant(this.prisma, input.processId, plantId);

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.assertCodeNotOnLabel(tx, equipmentId, input.equipmentCode);
      return tx.equipment.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { equipment_id: equipmentId, version_no: version },
        data: {
          equipment_name: input.equipmentName,
          equipment_type_code: input.equipmentTypeCode,
          calibration_required: input.calibrationRequired,
          ...optional('equipment_code', input.equipmentCode),
          ...optionalText('name_vi', input.nameVi),
          ...optional('production_line_id', input.productionLineId),
          ...optional('process_id', input.processId),
          ...optional('calibration_cycle_type_code', input.calibrationCycleTypeCode),
          ...optional('calibration_cycle_interval', input.calibrationCycleInterval),
          ...optional('precision_value', input.precisionValue),
          ...optional('precision_uom_id', input.precisionUomId),
          // 사출기를 다른 유형으로 바꾸면 남아 있던 톤수를 지운다 — 톤수 칸이 없는 화면은 null 을 보내지 못한다.
          ...optional('tonnage', input.equipmentTypeCode === INJECTION_MOLDING ? input.tonnage : null),
          ...optionalText('model_name', input.modelName),
          version_no: { increment: 1 },
        },
      });
    });
    await this.assertExists(equipmentId, updated.count);
    return this.get(equipmentId);
  }

  async setActive(
    equipmentId: number,
    version: number,
    isActive: boolean,
  ): Promise<EquipmentResult> {
    const updated = await this.prisma.equipment.updateMany({
      where: { equipment_id: equipmentId, version_no: version },
      data: { is_active: isActive, version_no: { increment: 1 } },
    });
    await this.assertExists(equipmentId, updated.count);
    return this.get(equipmentId);
  }

  /**
   * 자산을 폐기한다. 사용 중지와 «다른 축»이다 — 중지는 목록에서 감추는 것이고 폐기는
   * 자산이 끝난 것이다(B-16). 전이는 상태기계 코어가 가른다.
   */
  async dispose(equipmentId: number, version: number): Promise<EquipmentResult> {
    const current = await this.prisma.equipment.findUnique({
      where: { equipment_id: equipmentId },
      select: { status_code: true },
    });
    if (!current) throw new NotFoundException('없는 설비입니다.');
    const transition = this.documentState.assertTransition(
      STATUS_COLUMN,
      'equipment-dispose',
      current.status_code,
    );

    const updated = await this.prisma.equipment.updateMany({
      where: { equipment_id: equipmentId, version_no: version },
      data: { status_code: transition.to, version_no: { increment: 1 } },
    });
    await this.assertExists(equipmentId, updated.count);
    return this.get(equipmentId);
  }

  /**
   * 계층 텍스트의 재료. 그룹은 나무라 최상위부터 차례로 담는다 — 화면이
   * 「공장 > 상위 그룹 > 하위 그룹 > 설비」로 잇는다(W-05-12 §5-3 · DR-004).
   */
  private async hierarchy(row: EquipmentRow): Promise<Hierarchy> {
    const plant = await this.prisma.plant.findUnique({
      where: { plant_id: row.plant_id },
      select: { plant_name: true },
    });

    const names: string[] = [];
    const seen = new Set<number>();
    let groupId = row.production_line_id === null ? null : Number(row.production_line_id);
    while (groupId !== null && !seen.has(groupId)) {
      seen.add(groupId);
      const group: { line_name: string; parent_line_id: bigint | null } | null =
        await this.prisma.production_line.findUnique({
          where: { production_line_id: groupId },
          select: { line_name: true, parent_line_id: true },
        });
      if (group === null) break;
      names.unshift(group.line_name);
      groupId = group.parent_line_id === null ? null : Number(group.parent_line_id);
    }

    return {
      plantName: plant?.plant_name ?? '',
      groupNames: names,
      equipmentName: row.equipment_name,
      // 「거짓이면 계층이 공장까지만 나온다. 화면은 빈칸이 아니라 «소속 그룹 없음»으로
      // 밝힌다」(계약) — 그래서 빈 배열과 별개의 칸이 필요하다.
      groupAssigned: row.production_line_id !== null,
    };
  }

  private async assertWritable(input: Omit<EquipmentWrite, 'equipmentCode'>): Promise<void> {
    // ⛔ 계약 — 「calibrationRequired 가 참이면 주기 두 칸이 함께 필요하다.
    // 주기 없이는 차기 예정일을 산출할 수 없다」. 주기 없이 참으로 두면 검교정 대상인데
    // 언제 해야 하는지 아무도 모르는 설비가 생긴다.
    const errors: ErrorItem[] = [];
    if (input.calibrationRequired) {
      if (input.calibrationCycleTypeCode == null) {
        errors.push(required('calibrationCycleTypeCode'));
      }
      if (input.calibrationCycleInterval == null) {
        errors.push(required('calibrationCycleInterval'));
      }
    }
    if ((input.precisionValue == null) !== (input.precisionUomId == null)) {
      errors.push({
        scope: 'field',
        field: input.precisionValue == null ? 'precisionValue' : 'precisionUomId',
        code: ERROR_CODE.PAIR,
        message: '정밀도 수치와 단위는 함께 넣거나 함께 비웁니다.',
      });
    }
    if (input.tonnage != null && input.equipmentTypeCode !== INJECTION_MOLDING) {
      errors.push({ scope: 'field', field: 'tonnage', code: ERROR_CODE.INVALID, message: '톤수는 사출기에만 넣을 수 있습니다.' });
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    await assertCodeValues(this.prisma, [
      // ⚠ 설비 «유형»은 계열마다 그룹이 다르다(계약) — 한 컬럼에 두 계열이 착지한다.
      // 요청에 계열 칸이 없으니 값이 INSTRUMENT_TYPE 의 쓰는 값이면 계측기 계열로 보고,
      // 아니면 설비 계열의 EQUIPMENT_TYPE 으로 검사한다(#369).
      {
        field: 'equipmentTypeCode',
        value: input.equipmentTypeCode,
        groupCode: await this.typeGroupOf(input.equipmentTypeCode),
      },
      {
        field: 'calibrationCycleTypeCode',
        value: input.calibrationCycleTypeCode,
        groupCode: 'CYCLE_TYPE',
      },
    ]);
  }

  /**
   * 유형 코드가 속한 계열 그룹 — 계측기 계열 값이면 INSTRUMENT_TYPE, 아니면 EQUIPMENT_TYPE.
   * 사용 중지 여부는 여기서 보지 않는다 — 중지된 계측기 유형도 제 그룹으로 검사해야 오류가 바른 그룹을 말한다.
   */
  private async typeGroupOf(typeCode: string): Promise<'INSTRUMENT_TYPE' | 'EQUIPMENT_TYPE'> {
    const instrument = await this.prisma.code_value.count({
      where: { code: typeCode, code_group: { group_code: 'INSTRUMENT_TYPE' } },
    });
    return instrument > 0 ? 'INSTRUMENT_TYPE' : 'EQUIPMENT_TYPE';
  }

  /** 설비 QR 라벨이 나간 횟수 — 1 이상이면 참조가 0이어도 코드를 잠근다. */
  private labelIssueCount(equipmentId: bigint, prisma: PrismaService | Prisma.TransactionClient = this.prisma): Promise<number> {
    return prisma.document_issue_log.count({
      where: { target_type_code: LABEL_TARGET_TYPE, document_type_code: LABEL_DOCUMENT_TYPE, target_id: equipmentId },
    });
  }

  /**
   * 라벨이 나간 설비는 코드를 바꾸지 못한다 — 붙여 둔 QR 이 읽히지 않게 된다(사용자 결정 2026-12-26).
   * 라벨 발행도 이 행을 먼저 잠근다. 잠근 뒤에 발행 이력을 세야 「센 뒤 발행」이 끼어들지 못한다.
   */
  private async assertCodeNotOnLabel(tx: Prisma.TransactionClient, equipmentId: number, equipmentCode: string | undefined): Promise<void> {
    if (equipmentCode === undefined) return;
    const [current] = await tx.$queryRaw<{ equipment_code: string }[]>(Prisma.sql`
      SELECT equipment_code FROM mdm.equipment WHERE equipment_id=${BigInt(equipmentId)} FOR NO KEY UPDATE`);
    if (current === undefined || current.equipment_code === equipmentCode) return;
    const issued = await this.labelIssueCount(BigInt(equipmentId), tx);
    if (issued === 0) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'equipmentCode',
        code: ERROR_CODE.STATE_LOCKED,
        message: `라벨이 ${issued}회 발행돼 현장에 나가 있어 코드를 바꿀 수 없습니다.`,
      },
    ]);
  }

  /** 「폐기된 뒤에는 다시 불러와도 편집이 풀리지 않는다」(계약 · B-16). */
  private async assertNotDisposed(equipmentId: number): Promise<bigint> {
    const row = await this.prisma.equipment.findUnique({
      where: { equipment_id: equipmentId },
      select: { status_code: true, plant_id: true },
    });
    if (!row) throw new NotFoundException('없는 설비입니다.');
    if (row.status_code !== DISPOSED) return row.plant_id;
    // ⛔ 400 이다 — 계약이 이 오퍼레이션의 409 설명에 「업무 규칙 위반(상태 잠김·참조
    // 존재)은 409 가 아니라 400 이다」로 적었다. 409 는 저장 충돌 전용이다.
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'screen',
        // ⛔ 재로드해도 풀리지 않는다 — 저장 충돌과 구분한다(G-1).
        code: ERROR_CODE.STATE_LOCKED,
        message: '폐기한 설비는 수정할 수 없습니다.',
      },
    ]);
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(equipmentId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.equipment.findUnique({
      where: { equipment_id: equipmentId },
      select: { equipment_id: true },
    });
    if (!exists) throw new NotFoundException('없는 설비입니다.');
    assertUpdated(0);
  }
}

function required(field: string): ErrorItem {
  return {
    scope: 'field',
    field,
    code: ERROR_CODE.REQUIRED,
    message: '검교정 대상 설비는 주기를 함께 넣습니다.',
  };
}

function view(row: EquipmentRow): EquipmentView {
  return {
    equipmentId: Number(row.equipment_id),
    plantId: Number(row.plant_id),
    equipmentCode: row.equipment_code,
    equipmentName: row.equipment_name,
    nameVi: row.name_vi,
    equipmentTypeCode: row.equipment_type_code,
    locationId: row.location_id === null ? null : Number(row.location_id),
    processId: row.process_id === null ? null : Number(row.process_id),
    productionLineId: row.production_line_id === null ? null : Number(row.production_line_id),
    statusCode: row.status_code,
    calibrationRequired: row.calibration_required,
    lastCalibrationDate: toDateString(row.last_calibration_date),
    calibrationDueDate: toDateString(row.calibration_due_date),
    isActive: row.is_active,
    calibrationCycleTypeCode: row.calibration_cycle_type_code,
    calibrationCycleInterval: row.calibration_cycle_interval,
    precisionValue: row.precision_value === null ? null : Number(row.precision_value),
    precisionUomId: row.precision_uom_id === null ? null : Number(row.precision_uom_id),
    tonnage: row.tonnage,
    modelName: row.model_name,
  };
}
