import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import {
  Editability,
  ReferenceQuery,
  Referrer,
  assertCodeValues,
  assertNotBlank,
  countReferences,
  filter,
  optional,
  referencePage,
  referenceWhere,
} from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { PagedResponse, pagedResponse } from '../../common/pagination';
import { NumberingService } from '../../core/numbering';
import { itemPlantWhere, plantCodeOf } from '../../mdm/item/item-plant';
import { PrismaService } from '../../prisma/prisma.service';
import { TerminalQualityReadScope, terminalQualityWorkOrderWhere } from '../../auth/terminal-quality-read-scope';
import { InspectionLevelCode } from '../inspection-level/inspection-level-rules';
import { writeItemLevelInTx } from '../inspection-level/item-level-write';
import { PlanDefectCodeView, assertPlanDefectCodes, readPlanDefectCodes, replacePlanDefectCodes } from './inspection-plan-defect-codes';
import { siteToday } from '../../planning/routing/routing.service';

/** `quality.inspection_plan` 을 FK 로 가리키는 자리 전부. 실측이고 e2e 가 대조한다. */
export const INSPECTION_PLAN_REFERRERS: readonly Referrer[] = [
  ['quality.inspection_plan_version', 'inspection_plan_id'],
  ['quality.inspection_plan_defect_code', 'inspection_plan_id'],
];

/** 코드 잠금은 버전이 붙었을 때만이다 — 자기 불량코드 목록은 「쓰이고 있다」가 아니다. */
const CODE_LOCKING_REFERRERS = INSPECTION_PLAN_REFERRERS.filter(([table]) => table !== 'quality.inspection_plan_defect_code');

/** 계약 `InspectionPlan` 과 동형. */
interface InspectionPlanView {
  inspectionPlanId: number;
  inspectionPlanCode: string;
  inspectionPlanName: string;
  nameKo: string | null;
  nameVi: string | null;
  itemId: number | null;
  processId: number | null;
  routingId: number | null;
  inspectionTypeCode: string;
  /** 검사 유형 공통 「기본 생략」(omf-all-around#212 · 장부 P-152). */
  defaultSkip: boolean;
  /** ⚠ 호환용 — `defaultSkip` 과 같은 값이다(#212 전 화면·POP 가 읽는다). */
  pqcSkipAllowed: boolean;
  /** RoHS 대상(Y/N) — 기록용이고 판정에 쓰지 않는다(사용자 결정 2026-12-07). */
  rohsFlag: boolean;
  isActive: boolean;
  /** 가장 최근 판의 상태 — 목록에만 싣는다. 화면이 기준마다 판 목록을 부르지 않게 한다. */
  latestVersionStatusCode?: string | null;
}

export interface InspectionPlanWrite {
  /** 수정은 필수. 등록 · 복사는 `InspectionPlanCreate` — 비울 수 있다. */
  inspectionPlanCode: string;
  inspectionPlanName: string;
  nameKo?: string | null;
  nameVi?: string | null;
  itemId?: number | null;
  processId?: number | null;
  routingId?: number | null;
  inspectionTypeCode: string;
  defaultSkip?: boolean;
  /** 호환용 — `defaultSkip` 이 없을 때만 그 값으로 쓴다. */
  pqcSkipAllowed?: boolean;
  /** 생략 — 등록 · 복사는 Y(true), 수정은 그대로. */
  rohsFlag?: boolean;
  /** IQC 기준 품목의 검사 수준 — 기본 정보와 한 트랜잭션에서 저장한다(omf-all-around#357). 생략 = 그대로. */
  inspectionLevelCode?: InspectionLevelCode;
  /** 검사 수준 변경 사유(선택) — 이력에 남는다. */
  inspectionLevelReason?: string | null;
  /** 창을 열 때 본 검사 수준의 판 — 미지정이었으면 `null`. 그 사이 바뀌었으면 409. 생략 = 판을 견주지 않는다. */
  inspectionLevelVersionNo?: number | null;
  /** 불량코드 목록(상세 코드 · 사용자 결정 2026-12-09) — 수정은 생략 = 그대로 · 빈 배열 = 모두 지움, 등록은 생략 = 빈 목록. */
  defectCodeIds?: number[];
}

/** 등록 · 복사는 기준코드를 비우면(생략 · 공백) 서버가 `QP-{YYYYMMDD}-{SEQ4}` 로 붙인다(omf-all-around#262). */
export type InspectionPlanCreate = Omit<InspectionPlanWrite, 'inspectionPlanCode'> & { inspectionPlanCode?: string };

export interface InspectionPlanQuery extends ReferenceQuery {
  /** 최신 판의 검사 항목에 XRF가 있는 기준만. false/생략은 제한 없음. */
  hasXrf?: boolean;
  inspectionTypeCode?: string;
  itemId?: number;
  processId?: number;
  plantId?: number;
}

type PlanRow = Prisma.inspection_planGetPayload<object>;

export interface InspectionPlanResult {
  inspectionPlan: InspectionPlanView;
  editability: Editability;
  defectCodes: PlanDefectCodeView[];
  versionNo: number;
}

/** 검사기준 헤더. 화면은 `W-06-02`(검사기준 등록 — IQC/PQC/OQC)가 소유한다. */
@Injectable()
export class InspectionPlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
  ) {}

  async list(query: InspectionPlanQuery): Promise<PagedResponse<InspectionPlanView>> {
    const page = referencePage(query);
    const xrfPlans = query.hasXrf ? await this.prisma.$queryRaw<{ inspection_plan_id: bigint }[]>`
      SELECT v.inspection_plan_id FROM quality.inspection_plan_version v
      WHERE EXISTS (SELECT 1 FROM quality.inspection_item_spec s
                    WHERE s.inspection_plan_version_id = v.inspection_plan_version_id AND s.data_type_code = ${'XRF'})
        AND NOT EXISTS (SELECT 1 FROM quality.inspection_plan_version newer
                        WHERE newer.inspection_plan_id = v.inspection_plan_id AND newer.plan_version > v.plan_version)` : null;
    const plantCode = query.plantId === undefined ? undefined : await plantCodeOf(this.prisma, query.plantId);
    const where = referenceWhere(
      query,
      { code: 'inspection_plan_code', name: 'inspection_plan_name' },
      {
        ...filter('item_id', query.itemId),
        ...(xrfPlans === null ? {} : { inspection_plan_id: { in: xrfPlans.map((row) => row.inspection_plan_id) } }),
        ...(query.inspectionTypeCode === undefined
          ? {}
          : { inspection_type_code: query.inspectionTypeCode }),
        // q 가 최상위 OR 를 쓴다 — 공장 조건은 AND 에 싣는다. 품목 없는 옛 「전 품목 공통」 기준은 보이지 않는다(omf-all-around#366).
        AND: [
          { item_id: { not: null } },
          ...(query.plantId === undefined ? [] : [{ item: itemPlantWhere(query.plantId, plantCode ?? null) }]),
          // 공정을 비운 기준은 어느 공정에나 쓴다 — 수동 등록이 받는 기준(manual-inspection-input)과 같은 판정이다.
          ...(query.processId === undefined ? [] : [{ OR: [{ process_id: query.processId }, { process_id: null }] }]),
        ],
      },
    );
    const [rows, total] = await Promise.all([
      this.prisma.inspection_plan.findMany({
        where,
        orderBy: { inspection_plan_code: 'asc' },
        skip: page.skip,
        take: page.take,
        include: { inspection_plan_version: { select: { status_code: true }, orderBy: { plan_version: 'desc' }, take: 1 } },
      }),
      this.prisma.inspection_plan.count({ where }),
    ]);
    return pagedResponse(
      rows.map((row) => ({ ...view(row), latestVersionStatusCode: row.inspection_plan_version[0]?.status_code ?? null })),
      total,
      page,
    );
  }

  async get(inspectionPlanId: number, scope?: TerminalQualityReadScope): Promise<InspectionPlanResult> {
    const row = await this.prisma.inspection_plan.findFirst({
      where: { inspection_plan_id: inspectionPlanId,
        ...(scope === undefined ? {} : { inspection_plan_version: { some: { inspection_request: {
          some: { work_order: terminalQualityWorkOrderWhere(scope) },
        } } } }) },
    });
    if (!row) throw new NotFoundException('없는 검사기준입니다.');

    const referenceCount = await countReferences(
      this.prisma,
      CODE_LOCKING_REFERRERS,
      row.inspection_plan_id,
    );
    return {
      inspectionPlan: view(row),
      editability: {
        codeEditable: referenceCount === 0,
        reason: referenceCount === 0 ? 'EDITABLE' : 'REFERENCED',
        referenceCount,
      },
      defectCodes: await readPlanDefectCodes(this.prisma, row.inspection_plan_id),
      versionNo: row.version_no,
    };
  }

  async create(body: InspectionPlanCreate, appUserId?: number): Promise<InspectionPlanView> {
    // 번호는 트랜잭션을 열기 «전»에 뽑는다(NumberingService 규약).
    const input = { ...body, inspectionPlanCode: await this.codeOrNext(body.inspectionPlanCode) };
    await this.assertWritable(input, null);

    return view(
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.inspection_plan.create({
          data: {
            inspection_plan_code: input.inspectionPlanCode,
            inspection_plan_name: input.inspectionPlanName,
            inspection_type_code: input.inspectionTypeCode,
            ...optional('name_ko', input.nameKo),
            ...optional('name_vi', input.nameVi),
            ...optional('item_id', input.itemId),
            ...processData(input),
            ...optional('routing_id', input.routingId),
            ...defaultSkipData(input),
            ...optional('rohs_flag', input.rohsFlag),
          },
        });
        await syncItemInspectionRequired(tx, input);
        if (input.defectCodeIds?.length) await replacePlanDefectCodes(tx, row.inspection_plan_id, input.defectCodeIds, appUserId);
        return row;
      }),
    );
  }

  async update(
    inspectionPlanId: number,
    version: number,
    input: InspectionPlanWrite,
    appUserId?: number,
  ): Promise<InspectionPlanResult> {
    await this.assertWritable(input, inspectionPlanId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.inspection_plan.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { inspection_plan_id: inspectionPlanId, version_no: version },
        data: {
          inspection_plan_code: input.inspectionPlanCode,
          inspection_plan_name: input.inspectionPlanName,
          inspection_type_code: input.inspectionTypeCode,
          ...optional('name_ko', input.nameKo),
          ...optional('name_vi', input.nameVi),
          ...optional('item_id', input.itemId),
          ...processData(input),
          ...optional('routing_id', input.routingId),
          ...defaultSkipData(input),
          ...optional('rohs_flag', input.rohsFlag),
          version_no: { increment: 1 },
        },
      });
      if (result.count > 0) {
        await syncItemInspectionRequired(tx, input);
        if (input.defectCodeIds !== undefined) await replacePlanDefectCodes(tx, inspectionPlanId, input.defectCodeIds, appUserId);
        if (input.inspectionLevelCode !== undefined) {
          const after = await tx.inspection_plan.findUnique({ where: { inspection_plan_id: inspectionPlanId } });
          await writePlanLevel(tx, after, input.inspectionLevelCode, input.inspectionLevelReason, input.inspectionLevelVersionNo, appUserId);
        }
      }
      return result;
    });
    await this.assertExists(inspectionPlanId, updated.count);
    return this.get(inspectionPlanId);
  }

  async setActive(
    inspectionPlanId: number,
    version: number,
    isActive: boolean,
  ): Promise<InspectionPlanResult> {
    if (isActive) {
      const row = await this.prisma.inspection_plan.findUnique({
        where: { inspection_plan_id: inspectionPlanId },
        select: { inspection_type_code: true, item_id: true },
      });
      if (row !== null) await this.assertSinglePqc(row, inspectionPlanId);
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.inspection_plan.updateMany({
        where: { inspection_plan_id: inspectionPlanId, version_no: version },
        data: { is_active: isActive, version_no: { increment: 1 } },
      });
      // 다시 사용하는 IQC 기준은 품목 「IQC 대상」을 그 기준에 맞춘다 — 사용 중지 동안 품목만 바뀌었을 수 있다(#215).
      if (result.count > 0 && isActive) {
        const row = await tx.inspection_plan.findUnique({
          where: { inspection_plan_id: inspectionPlanId },
          select: { inspection_type_code: true, item_id: true, default_skip: true, is_active: true },
        });
        if (row !== null) {
          await syncItemInspectionRequired(tx, {
            inspectionTypeCode: row.inspection_type_code,
            itemId: row.item_id === null ? null : Number(row.item_id),
            defaultSkip: row.default_skip,
          });
        }
      }
      return result;
    });
    await this.assertExists(inspectionPlanId, updated.count);
    return this.get(inspectionPlanId);
  }

  private async assertWritable(
    input: InspectionPlanWrite,
    self: number | null,
  ): Promise<void> {
    assertNotBlank([
      ['inspectionPlanCode', input.inspectionPlanCode],
      ['inspectionPlanName', input.inspectionPlanName],
    ]);
    // ⚠ 설비 점검의 `inspectionTypeCode`(DAILY·MONTHLY·MAINTENANCE)와 «같은 이름 다른 값»
    // 이라 그룹을 가른다(계약 · omf-mes#186).
    await assertCodeValues(this.prisma, [
      {
        field: 'inspectionTypeCode',
        value: input.inspectionTypeCode,
        groupCode: 'QUALITY_INSPECTION_TYPE',
      },
    ]);
    await this.assertCodeFree(input.inspectionPlanCode, self);
    await this.assertSinglePqc({ inspection_type_code: input.inspectionTypeCode, item_id: input.itemId }, self);
    await this.assertTargets(input, self);
    await assertPlanDefectCodes(this.prisma, input.defectCodeIds);
  }

  /**
   * PQC 기준은 제품(품목)에 하나만 사용한다(사용자 결정 2026-11-04) — 의뢰는 품목으로 기준을 고르고, 둘이면 고르지 못해
   * 검사 항목 없는 의뢰가 된다. 수정 본문에 품목이 없으면(보내지 않음) 저장된 값을 본다.
   */
  private async assertSinglePqc(
    target: { inspection_type_code: string; item_id: bigint | number | null | undefined },
    self: number | null,
  ): Promise<void> {
    if (target.inspection_type_code !== 'PQC') return;
    const itemId =
      target.item_id !== undefined || self === null
        ? (target.item_id ?? null)
        : ((await this.prisma.inspection_plan.findUnique({ where: { inspection_plan_id: self }, select: { item_id: true } }))?.item_id ?? null);
    const other = await this.prisma.inspection_plan.findFirst({
      where: {
        inspection_type_code: 'PQC',
        is_active: true,
        item_id: itemId,
        ...(self === null ? {} : { inspection_plan_id: { not: self } }),
      },
      select: { inspection_plan_code: true },
    });
    if (other === null) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'itemId',
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['inspectionTypeCode', 'itemId'],
        message: `이 품목에는 사용 중인 공정검사(PQC) 기준이 이미 있습니다(${other.inspection_plan_code}).`,
      },
    ]);
  }

  /**
   * ⚠ `item_id`·`process_id`·`routing_id` 가 모두 NULL 허용이라 「적용 우선순위 규칙」이
   * 필요한데 계약이 「§8-4 미정」이라 적었다. 서버는 **실재만 본다** — 우선순위를 지어내면
   * 그것이 사실상의 업무 규칙이 된다.
   */
  private async assertTargets(input: InspectionPlanWrite, self: number | null): Promise<void> {
    const errors: ErrorItem[] = [];
    // 품목은 꼭 있어야 한다 — 「전 품목 공통」 기준은 없앴다(omf-all-around#366). 수정에서 보내지 않으면 저장된 값을 둔다.
    if (input.itemId === null || (self === null && input.itemId === undefined)) {
      errors.push({ scope: 'field', field: 'itemId', code: ERROR_CODE.REQUIRED, message: '품목을 선택하세요.' });
    }
    const checks: [string, number | null | undefined, () => Promise<unknown>][] = [
      ['itemId', input.itemId, () =>
        this.prisma.item.findUnique({ where: { item_id: input.itemId as number }, select: { item_id: true } })],
      ['processId', input.processId, () =>
        this.prisma.process.findUnique({ where: { process_id: input.processId as number }, select: { process_id: true } })],
      ['routingId', input.routingId, () =>
        this.prisma.routing.findUnique({ where: { routing_id: input.routingId as number }, select: { routing_id: true } })],
    ];
    for (const [field, value, find] of checks) {
      if (value == null) continue;
      if (await find()) continue;
      errors.push({ scope: 'field', field, code: ERROR_CODE.INVALID, message: '없는 대상입니다.' });
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  }

  private async assertCodeFree(code: string, self: number | null): Promise<void> {
    const taken = await this.prisma.inspection_plan.findUnique({
      where: { inspection_plan_code: code },
      select: { inspection_plan_id: true },
    });
    if (!taken || (self !== null && Number(taken.inspection_plan_id) === self)) return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'inspectionPlanCode',
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['inspectionPlanCode'],
        message: '이미 있는 검사기준 코드입니다.',
      },
    ]);
  }

  /** 비운 코드는 채번한다 — 기간 키는 현장 날짜(마스터 코드라 영업일이 없다). */
  private async codeOrNext(code: string | undefined): Promise<string> {
    const trimmed = (code ?? '').trim();
    if (trimmed !== '') return trimmed;
    return this.numbering.next('INSPECTION_PLAN', null, siteToday());
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(inspectionPlanId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.inspection_plan.findUnique({
      where: { inspection_plan_id: inspectionPlanId },
      select: { inspection_plan_id: true },
    });
    if (!exists) throw new NotFoundException('없는 검사기준입니다.');
    assertUpdated(0);
  }
}

function view(row: PlanRow): InspectionPlanView {
  return {
    inspectionPlanId: Number(row.inspection_plan_id),
    inspectionPlanCode: row.inspection_plan_code,
    inspectionPlanName: row.inspection_plan_name,
    nameKo: row.name_ko,
    nameVi: row.name_vi,
    itemId: row.item_id === null ? null : Number(row.item_id),
    processId: row.process_id === null ? null : Number(row.process_id),
    routingId: row.routing_id === null ? null : Number(row.routing_id),
    inspectionTypeCode: row.inspection_type_code,
    defaultSkip: row.default_skip,
    pqcSkipAllowed: row.default_skip,
    rohsFlag: row.rohs_flag,
    isActive: row.is_active,
  };
}

/**
 * 품목 전용 IQC 기준의 「기본 생략」에 품목 「수입검사 대상」을 반대로 맞춘다 — 두 설정은 같은 뜻이다(omf-all-around#215).
 * PQC·OQC 는 맞추지 않는다. 이미 맞으면 품목 행을 건드리지 않는다(품목 화면의 저장 토큰을 지킨다).
 */
async function syncItemInspectionRequired(
  tx: Prisma.TransactionClient,
  input: Pick<InspectionPlanWrite, 'inspectionTypeCode' | 'itemId' | 'defaultSkip' | 'pqcSkipAllowed'>,
): Promise<void> {
  const skip = input.defaultSkip ?? input.pqcSkipAllowed;
  if (input.inspectionTypeCode !== 'IQC' || input.itemId === undefined || input.itemId === null || skip === undefined) {
    return;
  }
  await tx.item.updateMany({
    where: { item_id: input.itemId, inspection_required: skip },
    data: { inspection_required: !skip, version_no: { increment: 1 } },
  });
}

/** PQC 기준은 공정에 붙지 않는다 — 제품에 붙고, 검사할 공정은 라우팅 「검사 관리」가 정한다(사용자 결정 2026-11-04). 옛 공정 값도 저장 때 비운다. */
function processData(input: Pick<InspectionPlanWrite, 'inspectionTypeCode' | 'processId'>): { process_id?: number | null } {
  return input.inspectionTypeCode === 'PQC' ? { process_id: null } : optional('process_id', input.processId);
}

/**
 * 「기본 생략」 쓰기. 옛 칸(`pqc_skip_allowed`)에도 같은 값을 쓴다 — 블루-그린 전환 중 옛 코드가 그 칸을 읽는다
 * (omf-all-around#212 · 다음 릴리스에서 칸 삭제).
 */
function defaultSkipData(input: InspectionPlanWrite): { default_skip?: boolean; pqc_skip_allowed?: boolean } {
  const value = input.defaultSkip ?? input.pqcSkipAllowed;
  return value === undefined ? {} : { default_skip: value, pqc_skip_allowed: value };
}

/** 검사 수준은 품목이 있는 IQC 기준에서만 받는다 — 저장 뒤 값으로 본다(이번 저장이 IQC·품목을 정할 수도 있다). 실패하면 기본 정보까지 되돌린다. */
async function writePlanLevel(
  tx: Prisma.TransactionClient,
  plan: { inspection_type_code: string; item_id: bigint | null } | null,
  levelCode: InspectionLevelCode,
  reason: string | null | undefined,
  expectedVersionNo: number | null | undefined,
  appUserId: number | undefined,
): Promise<void> {
  if (plan === null || plan.inspection_type_code !== 'IQC' || plan.item_id === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'inspectionLevelCode',
        code: ERROR_CODE.INVALID,
        message: '검사 수준은 품목이 있는 IQC 검사 기준에서만 정할 수 있습니다.',
      },
    ]);
  }
  await writeItemLevelInTx(tx, plan.item_id, levelCode, reason, appUserId, expectedVersionNo);
}
