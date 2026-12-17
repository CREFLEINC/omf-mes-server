import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import {
  Editability,
  Referrer,
  SEQ_PARKING_OFFSET,
  assertCodeValues,
  assertNotBlank,
  countReferences,
  optional,
  toDateString,
} from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { AQL_SAMPLING, isAqlValue, isInspectionLevel } from '../../core/quality/aql';
import { PrismaService } from '../../prisma/prisma.service';
import { TERMINAL_OQC_PLAN_VERSION, TerminalQualityReadScope, terminalInspectionRequestWhere } from '../../auth/terminal-quality-read-scope';
import { REVISION_STATUS } from '../../planning/revision-status';
import { siteToday } from '../../planning/routing/routing.service';
import { PlanDefectCodeView, readPlanDefectCodes } from './inspection-plan-defect-codes';
import { copyVersionAttachments, dropVersionAttachments } from './inspection-plan-drawing';
import { changedFields, itemChanges, recordPlanVersionAudit } from './inspection-plan-version-audit';
import { NO_XRF, XrfItemView, assertXrfItems, xrfItemViews, xrfMaterialColumn } from './inspection-item-xrf';

/** `quality.inspection_plan_version` 을 FK 로 가리키는 자리 전부. e2e 가 대조한다. */
export const PLAN_VERSION_REFERRERS: readonly Referrer[] = [
  ['quality.inspection_item_spec', 'inspection_plan_version_id'],
  ['quality.inspection_request', 'inspection_plan_version_id'],
];

/** 계약 `InspectionPlanVersion` 과 동형. */
interface VersionView {
  inspectionPlanVersionId: number;
  inspectionPlanId: number;
  planVersion: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  samplingMethodCode: string;
  aqlValue: number | null;
  acceptanceNumber: number | null;
  rejectionNumber: number | null;
  inspectionFrequencyCode: string | null;
  frequencyIntervalValue: number | null;
  frequencyIntervalUomCode: string | null;
  statusCode: string;
  samplingRatio: number | null;
  samplingQty: number | null;
  /** 검사 지시문 한 칸(omf-all-around#261 — 한/베 두 칸을 걷었다). */
  guideText: string | null;
  /** AQL 검사 수준(G-I~G-III · S-1~S-4 · omf-all-around#264) — 품목별 IQC 검사 수준(엄격도)과 다른 축이다. */
  aqlInspectionLevelCode: string | null;
  /** 검사 방법 글(사용자 결정 2026-12-07) — 항목별 `inspectionMethodCode` 와 따로 버전에 한 줄 적는다. */
  inspectionMethodText: string | null;
}

/** 적용 시작일·종료일은 받지 않는다 — 서버가 처음 저장한 날·사용 중지한 날로 정한다(사용자 결정 2026-11-30). */
export interface VersionWrite {
  samplingMethodCode: string;
  aqlValue?: number | null;
  acceptanceNumber?: number | null;
  rejectionNumber?: number | null;
  /** 기록용 — 화면은 받지 않는다(omf-all-around#263). 생략하면 그대로 둔다(등록이면 비움). */
  inspectionFrequencyCode?: string | null;
  frequencyIntervalValue?: number | null;
  frequencyIntervalUomCode?: string | null;
  samplingRatio?: number | null;
  samplingQty?: number | null;
  /** 검사 지시문(omf-all-around#252 · 한 칸 #261) — 생략하면 그대로 둔다. */
  guideText?: string | null;
  /** AQL 검사 수준(omf-all-around#264) — 생략하면 그대로 둔다. */
  aqlInspectionLevelCode?: string | null;
  /** 검사 방법 글 — 생략하면 그대로 둔다. 공백만이면 비운다. */
  inspectionMethodText?: string | null;
}

/**
 * 엑셀 올리기 전용(omf-all-around#199 · 장부 P-140). 기준서에 샘플 비율·개수가 없을 수 있다(「1kg」) —
 * 작성중 버전은 비워 두고 확정이 막는다.
 */
export interface DraftOptions {
  allowMissingRatio?: boolean;
}

export interface VersionCreate extends VersionWrite {
  inspectionPlanId: number;
}

/** 계약 `InspectionItemSpec` 과 동형. */
interface ItemSpecView {
  inspectionItemSpecId: number;
  inspectionPlanVersionId: number;
  sequenceNo: number;
  inspectionItemCode: string;
  inspectionItemName: string;
  nameKo: string | null;
  nameVi: string | null;
  dataTypeCode: string;
  uomId: number | null;
  targetValue: number | null;
  lowerLimit: number | null;
  upperLimit: number | null;
  measurementCount: number;
  acceptanceNumber: number | null;
  inspectionMethodCode: string | null;
  defaultInspectionEquipmentId: number | null;
  requiredFlag: boolean;
  automaticJudgment: boolean;
  /** XRF 항목(부위)의 재질 — 응답은 `withXrf` 가 이름 · 한도를 붙인다(사용자 결정 2026-12-17). */
  xrfMaterialId: number | null;
}

export interface ItemSpecUpsert {
  inspectionItemSpecId?: number;
  inspectionPlanVersionId: number;
  sequenceNo: number;
  /** 비우면(생략 · 공백) `ITEM-{순서 3자리}` 로 붙는다(omf-all-around#262). */
  inspectionItemCode?: string;
  inspectionItemName: string;
  nameKo?: string | null;
  nameVi?: string | null;
  dataTypeCode: string;
  uomId?: number | null;
  targetValue?: number | null;
  lowerLimit?: number | null;
  upperLimit?: number | null;
  measurementCount: number;
  acceptanceNumber?: number | null;
  inspectionMethodCode?: string | null;
  defaultInspectionEquipmentId?: number | null;
  requiredFlag: boolean;
  automaticJudgment: boolean;
  xrfMaterialId?: number | null;
}

type VersionRow = Prisma.inspection_plan_versionGetPayload<object>;
type SpecRow = Prisma.inspection_item_specGetPayload<object>;

export interface VersionResult {
  inspectionPlanVersion: VersionView;
  editability: Editability;
  /** 이 버전이 속한 «기준»의 불량코드 목록 — 의뢰가 가진 버전 id 로 결과 입력 화면이 한 번에 받는다. */
  defectCodes: PlanDefectCodeView[];
  versionNo: number;
}

/** 검사기준 버전. 화면은 `W-06-02` 의 버전 목록·상세다. */
@Injectable()
export class InspectionPlanVersionService {
  constructor(private readonly prisma: PrismaService) {}

  /** 「최신이 위」 — Routing Rev 목록과 같은 형태다. 상태를 가리지 않고 전부 낸다. */
  async list(inspectionPlanId: number): Promise<VersionView[]> {
    const rows = await this.prisma.inspection_plan_version.findMany({
      where: { inspection_plan_id: inspectionPlanId },
      orderBy: { plan_version: 'desc' },
    });
    return rows.map(view);
  }

  async get(versionId: number, scope?: TerminalQualityReadScope): Promise<VersionResult> {
    const row = await this.load(versionId, scope);
    const referenceCount = await countReferences(
      this.prisma,
      PLAN_VERSION_REFERRERS,
      row.inspection_plan_version_id,
    );
    return {
      inspectionPlanVersion: view(row),
      editability: {
        codeEditable: referenceCount === 0,
        reason: referenceCount === 0 ? 'EDITABLE' : 'REFERENCED',
        referenceCount,
      },
      defectCodes: await readPlanDefectCodes(this.prisma, row.inspection_plan_id),
      versionNo: row.version_no,
    };
  }

  /** 「기준에 아직 버전이 하나도 없을 때만 쓴다」(계약). 두 번째부터는 `:new-revision`. */
  async create(input: VersionCreate, options: DraftOptions = {}, actorId?: number | null): Promise<VersionView> {
    await this.assertWritable(input, options);
    await this.assertAqlPlanType(input.inspectionPlanId, input.samplingMethodCode);
    const plan = await this.prisma.inspection_plan.findUnique({
      where: { inspection_plan_id: input.inspectionPlanId },
      select: { inspection_plan_id: true },
    });
    if (!plan) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        {
          scope: 'field',
          field: 'inspectionPlanId',
          code: ERROR_CODE.INVALID,
          message: '없는 검사기준입니다.',
        },
      ]);
    }

    const existing = await this.prisma.inspection_plan_version.findFirst({
      where: { inspection_plan_id: input.inspectionPlanId },
      select: { inspection_plan_version_id: true },
    });
    if (existing) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        {
          scope: 'field',
          field: 'inspectionPlanId',
          code: ERROR_CODE.UNIQUE_VIOLATION,
          uniqueScope: ['inspectionPlanId'],
          message: '이 기준에는 이미 버전이 있습니다. 신규 버전은 최신 확정 버전에서 발행합니다.',
        },
      ]);
    }

    return this.prisma.$transaction(async (tx) => {
      const created = view(
        await tx.inspection_plan_version.create({
          data: {
            inspection_plan_id: input.inspectionPlanId,
            plan_version: 1,
            status_code: REVISION_STATUS.DRAFT,
            effective_from: new Date(siteToday()),
            ...writeData(input),
          },
        }),
      );
      await recordPlanVersionAudit(tx, {
        versionId: created.inspectionPlanVersionId,
        eventTypeCode: 'CREATE',
        actorId,
        after: changedFields({}, { ...created }, VERSION_AUDIT_IGNORED).after,
      });
      return created;
    });
  }

  /** 「상태=작성중일 때만 허용한다」(계약 §5-4). */
  async update(
    versionId: number,
    version: number,
    input: VersionWrite,
    options: DraftOptions = {},
    actorId?: number | null,
  ): Promise<VersionResult> {
    await this.assertWritable(input, options);
    await this.assertDraft(versionId, '수정');
    const loaded = await this.load(versionId);
    await this.assertAqlPlanType(loaded.inspection_plan_id, input.samplingMethodCode);
    const before = view(loaded);

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.inspection_plan_version.updateMany({
        // ⛔ version_no 를 조건에 건다. 0행이면 그 사이 누가 먼저 저장했다.
        where: { inspection_plan_version_id: versionId, version_no: version },
        data: { ...writeData(input), version_no: { increment: 1 } },
      });
      const row = result.count === 0
        ? null
        : await tx.inspection_plan_version.findUnique({ where: { inspection_plan_version_id: versionId } });
      if (row) {
        const diff = changedFields({ ...before }, { ...view(row) }, VERSION_AUDIT_IGNORED);
        if (Object.keys(diff.after).length > 0 || Object.keys(diff.before).length > 0) {
          await recordPlanVersionAudit(tx, { versionId, eventTypeCode: 'UPDATE', actorId, ...diff });
        }
      }
      return result;
    });
    await this.assertExists(versionId, updated.count);
    return this.get(versionId);
  }

  // ── 검사 항목 ───────────────────────────────────────────────────────────

  async listItems(versionId: number, scope?: TerminalQualityReadScope): Promise<ItemSpecView[]> {
    await this.load(versionId, scope);
    return this.readItems(versionId);
  }

  /**
   * ⛔ **행 교체가 아니다.** 계약이 이유를 적었다 — 「`inspection_measurement` 가 이 항목을
   * NOT NULL FK 로 참조하므로 서버는 기존 행을 유지하며 순서만 갱신해야 한다」.
   * 공정 라인(`routing_operation`)과 같은 형태이고 같은 수법을 쓴다.
   *
   * `allowNumericWithoutUom` — 엑셀 가져오기만 켠다. 기준서에 단위 칸이 없어 수치 항목이
   * 단위 없이 들어오고, 화면에서 저장할 때 채우게 한다(사용자 결정 2026-11-10).
   */
  async replaceItems(
    versionId: number,
    body: ItemSpecUpsert[],
    actorId?: number | null,
    options: { allowNumericWithoutUom?: boolean } = {},
  ): Promise<ItemSpecView[]> {
    await this.assertDraft(versionId, '검사 항목을 저장');
    const beforeItems = await this.readItems(versionId);
    const savedCodes = new Map(beforeItems.map((item) => [item.inspectionItemSpecId, item.inspectionItemCode]));
    const items = body.map((item) => ({ ...item, inspectionItemCode: itemCodeOf(item, savedCodes) }));
    const existing = await this.prisma.inspection_item_spec.findMany({
      where: { inspection_plan_version_id: versionId },
      select: { inspection_item_spec_id: true },
    });
    const known = new Set(existing.map((row) => Number(row.inspection_item_spec_id)));

    assertItemShape(versionId, items, known);
    if (!options.allowNumericWithoutUom) assertNumericUom(items);
    await this.assertItemTargets(items);
    await assertXrfItems(this.prisma, items);

    const keep = new Set(
      items.map((item) => item.inspectionItemSpecId).filter((id): id is number => id !== undefined),
    );
    const removed = [...known].filter((id) => !keep.has(id));
    await this.assertRemovable(removed);

    try {
      await this.prisma.$transaction(async (tx) => {
        if (removed.length > 0) {
          await tx.inspection_item_spec.deleteMany({
            where: { inspection_item_spec_id: { in: removed } },
          });
        }
        if (keep.size > 0) {
          await tx.$executeRaw`
            UPDATE quality.inspection_item_spec
               SET sequence_no = sequence_no + ${SEQ_PARKING_OFFSET}
             WHERE inspection_plan_version_id = ${versionId}`;
        }
        for (const item of items) {
          if (item.inspectionItemSpecId === undefined) {
            await tx.inspection_item_spec.create({ data: itemData(versionId, item) });
            continue;
          }
          await tx.inspection_item_spec.update({
            where: { inspection_item_spec_id: item.inspectionItemSpecId },
            data: itemData(versionId, item),
          });
        }
        const afterRows = await tx.inspection_item_spec.findMany({
          where: { inspection_plan_version_id: versionId },
          orderBy: { sequence_no: 'asc' },
        });
        const diff = itemChanges(
          beforeItems.map((item) => ({ ...item })),
          afterRows.map((row) => ({ ...itemView(row) })),
        );
        if (diff) await recordPlanVersionAudit(tx, { versionId, eventTypeCode: 'UPDATE', actorId, ...diff });
      });
    } catch (error) {
      if (isCollectionChannelItemReferenceError(error)) throw itemReferenceLocked();
      throw error;
    }

    return this.readItems(versionId);
  }

  // ── 상태 전이 ───────────────────────────────────────────────────────────

  /** 작성중 → 확정. 「검사 항목이 1건 이상이어야 한다」(계약 — 400 `LINE_REQUIRED`). */
  async confirm(versionId: number, actorId?: number | null): Promise<number> {
    const row = await this.load(versionId);
    if (row.status_code !== REVISION_STATUS.DRAFT) throw locked('확정');
    // 엑셀로 들어온 작성중 버전은 비율·개수가 비어 있을 수 있다 — 확정 전에 화면에서 채우게 여기서 막는다.
    assertSamplingRatio({
      samplingMethodCode: row.sampling_method_code,
      samplingRatio: row.sampling_ratio === null ? null : Number(row.sampling_ratio),
      samplingQty: row.sampling_qty === null ? null : Number(row.sampling_qty),
      aqlValue: row.aql_value === null ? null : Number(row.aql_value),
      aqlInspectionLevelCode: row.aql_inspection_level_code,
    });
    await this.assertAqlPlanType(row.inspection_plan_id, row.sampling_method_code);

    const items = await this.prisma.inspection_item_spec.count({
      where: { inspection_plan_version_id: versionId },
    });
    if (items === 0) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        {
          scope: 'screen',
          code: ERROR_CODE.LINE_REQUIRED,
          message: '검사 항목이 한 줄도 없습니다. 항목을 저장한 뒤 확정하세요.',
        },
      ]);
    }

    await this.transition(versionId, REVISION_STATUS.DRAFT, REVISION_STATUS.CONFIRMED, actorId);
    return versionId;
  }

  /** 확정 → 사용 중지(화면 이름 · 상태값은 OBSOLETE). 재사용으로 되돌린다(omf-all-around#258). */
  async obsolete(versionId: number, actorId?: number | null): Promise<number> {
    const row = await this.load(versionId);
    if (row.status_code !== REVISION_STATUS.CONFIRMED) throw locked('사용 중지');

    // 사용 중지한 날이 종료일이다(사용자 결정 2026-11-30). 시작일을 앞날로 넣었던 옛 버전은 시작일에 맞춘다 —
    // `ck_inspection_plan_version_dates` 가 종료일 < 시작일을 막는다.
    const today = new Date(siteToday());
    const effectiveTo = today < row.effective_from ? row.effective_from : today;
    await this.transition(versionId, REVISION_STATUS.CONFIRMED, REVISION_STATUS.OBSOLETE, actorId, {
      effectiveTo: { before: row.effective_to, after: effectiveTo },
    });
    return versionId;
  }

  /**
   * 사용 중지 → 확정(재사용 · omf-all-around#258). 다른 확정 버전은 건드리지 않는다 — 확정과 같은 규칙.
   * 내용은 사용 중지 때 그대로라 확정 전 검사를 다시 하지 않는다.
   */
  async reactivate(versionId: number, actorId?: number | null): Promise<number> {
    const row = await this.load(versionId);
    if (row.status_code !== REVISION_STATUS.OBSOLETE) throw locked('재사용');
    // 종료일을 비운다 — 남겨 두면 다시 쓰는 버전이 지난 종료일에 걸려 검사 의뢰가 찾지 못한다.
    const effectiveTo = { before: row.effective_to, after: null };
    await this.transition(versionId, REVISION_STATUS.OBSOLETE, REVISION_STATUS.CONFIRMED, actorId, { effectiveTo, guard: async (tx) => {
      // 검사 의뢰는 기준마다 가장 높은 확정 판만 쓴다(`latestPerPlan`) — 더 새 확정 판이 있으면 다시 써도 쓰이지 않는다.
      // ⛔ `FOR UPDATE` — 판정과 상태 변경 사이에 더 새 판이 확정되지 않게 같은 기준의 판들을 잠근다.
      const newer = await tx.$queryRaw<{ plan_version: number }[]>`
        SELECT plan_version
          FROM quality.inspection_plan_version
         WHERE inspection_plan_id = ${row.inspection_plan_id}
           AND status_code = ${REVISION_STATUS.CONFIRMED}
           AND plan_version > ${row.plan_version}
         ORDER BY plan_version DESC
           FOR UPDATE`;
      if (newer.length > 0) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          {
            scope: 'screen',
            code: ERROR_CODE.STATE_LOCKED,
            message: `더 새 확정 버전(버전 ${String(newer[0].plan_version)})이 있어 다시 사용해도 검사에 쓰이지 않습니다. 그 버전을 사용 중지한 뒤 다시 사용하세요.`,
          },
        ]);
      }
    } });
    return versionId;
  }

  /** 상태(와 종료일)만 바꾸고 그 사실을 같은 트랜잭션에서 이력으로 남긴다(#196). */
  private async transition(
    versionId: number,
    from: string,
    to: string,
    actorId?: number | null,
    options: {
      /** 사용 중지·재사용이 함께 바꾸는 종료일. */
      effectiveTo?: { before: Date | null; after: Date | null };
      /** 상태를 바꾸기 전 같은 트랜잭션에서 볼 것(재사용의 더 새 확정 판 검사). */
      guard?: (tx: Prisma.TransactionClient) => Promise<void>;
    } = {},
  ): Promise<void> {
    const { effectiveTo, guard } = options;
    const before = toDateString(effectiveTo?.before ?? null);
    const after = toDateString(effectiveTo?.after ?? null);
    const dates = effectiveTo === undefined || before === after ? null : { before, after };
    await this.prisma.$transaction(async (tx) => {
      await guard?.(tx);
      // 상태를 조건에 건다 — 읽은 뒤 다른 요청이 먼저 바꿨으면 0행이다.
      const changed = await tx.inspection_plan_version.updateMany({
        where: { inspection_plan_version_id: versionId, status_code: from },
        data: {
          status_code: to,
          version_no: { increment: 1 },
          ...(effectiveTo === undefined ? {} : { effective_to: effectiveTo.after }),
        },
      });
      if (changed.count === 0) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          {
            scope: 'screen',
            code: ERROR_CODE.STATE_LOCKED,
            message: '그 사이 버전 상태가 바뀌었습니다. 새로고침한 뒤 다시 하세요.',
          },
        ]);
      }
      await recordPlanVersionAudit(tx, {
        versionId,
        eventTypeCode: 'UPDATE',
        actorId,
        before: { statusCode: from, ...(dates === null ? {} : { effectiveTo: dates.before }) },
        after: { statusCode: to, ...(dates === null ? {} : { effectiveTo: dates.after }) },
      });
    });
  }

  /**
   * 작성중 버전을 지운다 — 잘못 발행한 신규 버전을 되돌리는 길이다(omf-all-around#198 · 장부 P-128).
   * 검사는 확정 버전만 쓰므로 작성중 버전을 가리키는 의뢰·측정은 정상 경로로는 생기지 않는다.
   * ⛔ 그래도 세어 막는다 — 지운 뒤 FK 위반이 500 으로 새지 않게.
   */
  async discard(versionId: number, actorId?: number | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // ⛔ `FOR UPDATE` — 판정과 삭제 사이에 확정이 끼면 확정 버전이 지워진다.
      const rows = await tx.$queryRaw<{ status_code: string; plan_version: number }[]>`
        SELECT status_code, plan_version
          FROM quality.inspection_plan_version
         WHERE inspection_plan_version_id = ${BigInt(versionId)}
           FOR UPDATE`;
      if (rows.length === 0) throw new NotFoundException('없는 검사기준 버전입니다.');
      if (rows[0].status_code !== REVISION_STATUS.DRAFT) throw locked('작성 취소');

      const specs = { inspection_plan_version_id: versionId };
      const [requested, measured, mapped] = await Promise.all([
        tx.inspection_request.count({ where: specs }),
        tx.inspection_measurement.count({ where: { inspection_item_spec: specs } }),
        tx.collection_channel.count({ where: { inspection_item: specs } }),
      ]);
      if (requested > 0 || measured > 0) throw locked('작성 취소');
      if (mapped > 0) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          {
            scope: 'screen',
            code: ERROR_CODE.STATE_LOCKED,
            message: '수집 채널이 연결된 검사 항목이 있어 작성을 취소할 수 없습니다. 연결을 먼저 해제하세요.',
          },
        ]);
      }

      await tx.inspection_item_spec.deleteMany({ where: specs });
      await dropVersionAttachments(tx, versionId);
      await tx.inspection_plan_version.delete({ where: specs });
      await recordPlanVersionAudit(tx, {
        versionId,
        eventTypeCode: 'DELETE',
        actorId,
        before: { planVersion: Number(rows[0].plan_version), statusCode: rows[0].status_code },
      });
    });
  }

  /**
   * 확정 버전을 복사해 작성중 버전을 새로 만든다 — 샘플링·판정 설정과 검사 항목 전부.
   *
   * ⚠ 새 번호는 「원본 +1」이 아니라 **기준의 최댓값 +1** 이다. 최신이 아닌 확정 버전에서
   * 부르면 원본 +1 이 이미 있어 `uq_inspection_plan_version` 이 깨진다(Routing 과 같은 판단 ·
   * 되돌림 §S-4).
   */
  async newRevision(versionId: number, actorId?: number | null): Promise<number> {
    const source = await this.load(versionId);
    if (source.status_code !== REVISION_STATUS.CONFIRMED) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        {
          scope: 'screen',
          code: ERROR_CODE.STATE_LOCKED,
          message: '확정된 버전에서만 신규 버전을 발행할 수 있습니다.',
        },
      ]);
    }

    return this.prisma.$transaction(async (tx) => {
      const latest = await tx.inspection_plan_version.aggregate({
        where: { inspection_plan_id: source.inspection_plan_id },
        _max: { plan_version: true },
      });
      const created = await tx.inspection_plan_version.create({
        data: {
          inspection_plan_id: source.inspection_plan_id,
          plan_version: (latest._max.plan_version ?? source.plan_version) + 1,
          status_code: REVISION_STATUS.DRAFT,
          // 원본 기간을 물려받지 않는다 — 발행한 날이 이 버전을 처음 저장한 날이다.
          effective_from: new Date(siteToday()),
          sampling_method_code: source.sampling_method_code,
          sampling_qty: source.sampling_qty,
          sampling_ratio: source.sampling_ratio,
          aql_value: source.aql_value,
          acceptance_number: source.acceptance_number,
          rejection_number: source.rejection_number,
          inspection_frequency_code: source.inspection_frequency_code,
          frequency_interval_value: source.frequency_interval_value,
          frequency_interval_uom_code: source.frequency_interval_uom_code,
          guide_text: source.guide_text,
          aql_inspection_level_code: source.aql_inspection_level_code,
          inspection_method_text: source.inspection_method_text,
        },
      });

      const items = await tx.inspection_item_spec.findMany({
        where: { inspection_plan_version_id: versionId },
        orderBy: { sequence_no: 'asc' },
      });
      for (const item of items) {
        await tx.inspection_item_spec.create({
          data: { ...specData(item), inspection_plan_version_id: created.inspection_plan_version_id },
        });
      }
      await copyVersionAttachments(tx, versionId, created.inspection_plan_version_id);

      await recordPlanVersionAudit(tx, {
        versionId: Number(created.inspection_plan_version_id),
        eventTypeCode: 'CREATE',
        actorId,
        after: { planVersion: created.plan_version, statusCode: created.status_code },
      });
      return Number(created.inspection_plan_version_id);
    });
  }

  /** 응답에 재질 코드 · 이름 · «지금» 한도를 붙인다. 감사 · 복사가 쓰는 항목 모양에는 넣지 않는다. */
  async withXrf(items: ItemSpecView[]): Promise<(ItemSpecView & XrfItemView)[]> {
    const views = await xrfItemViews(this.prisma, items.map((item) => item.xrfMaterialId));
    return items.map((item) => ({ ...item, ...(item.xrfMaterialId === null ? NO_XRF : (views.get(item.xrfMaterialId) ?? NO_XRF)) }));
  }

  // ── 읽기·검사 ───────────────────────────────────────────────────────────

  private async readItems(versionId: number): Promise<ItemSpecView[]> {
    const rows = await this.prisma.inspection_item_spec.findMany({
      where: { inspection_plan_version_id: versionId },
      orderBy: { sequence_no: 'asc' },
    });
    return rows.map(itemView);
  }

  private async load(versionId: number, scope?: TerminalQualityReadScope): Promise<VersionRow> {
    // 단말은 자기가 볼 수 있는 의뢰(PQC 작업지시 · 자기 공장 OQC)에 걸린 버전만 — 의뢰 목록과 같은 범위다.
    // OQC 의뢰는 작업지시가 없어 작업지시만 보면 POP OQC 가 안내 문구를 못 읽는다(omf-all-around#252).
    const row = await this.prisma.inspection_plan_version.findFirst({
      where: { inspection_plan_version_id: versionId,
        ...(scope === undefined ? {} : { OR: [
          { inspection_request: { some: await terminalInspectionRequestWhere(this.prisma, scope) } },
          TERMINAL_OQC_PLAN_VERSION,
        ] }) },
    });
    if (!row) throw new NotFoundException('없는 검사기준 버전입니다.');
    return row;
  }

  private async assertDraft(versionId: number, action: string): Promise<void> {
    const row = await this.load(versionId);
    if (row.status_code === REVISION_STATUS.DRAFT) return;
    throw locked(action);
  }

  /**
   * AQL 샘플링은 IQC 기준에서만 쓴다(사용자 결정 2026-11-12 · omf-all-around#264) — PQC · OQC 경로는 표의 판정 수를
   * 읽지 않아(검사 수량 · 일괄 검사대기 · 판정 사유) 저장되면 조용히 다른 기준으로 검사한다.
   */
  private async assertAqlPlanType(planId: number | bigint, samplingMethodCode: string): Promise<void> {
    if (samplingMethodCode !== AQL_SAMPLING) return;
    const plan = await this.prisma.inspection_plan.findUnique({
      where: { inspection_plan_id: BigInt(planId) },
      select: { inspection_type_code: true },
    });
    if (plan === null || plan.inspection_type_code === 'IQC') return;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'field',
        field: 'samplingMethodCode',
        code: ERROR_CODE.INVALID,
        message: 'AQL 샘플링은 IQC 검사 기준에서만 쓸 수 있습니다.',
      },
    ]);
  }

  private async assertWritable(input: VersionWrite, options: DraftOptions): Promise<void> {
    await assertCodeValues(this.prisma, [
      {
        field: 'samplingMethodCode',
        value: input.samplingMethodCode,
        groupCode: 'INSPECTION_SAMPLING_METHOD',
      },
      {
        field: 'inspectionFrequencyCode',
        value: input.inspectionFrequencyCode,
        groupCode: 'INSPECTION_FREQUENCY',
      },
    ]);
    assertSamplingRatio(input, options);
    assertGuideText(input);
  }

  private async assertItemTargets(items: ItemSpecUpsert[]): Promise<void> {
    await assertCodeValues(
      this.prisma,
      items.flatMap((item, index) => [
        {
          field: `items[${index}].dataTypeCode`,
          value: item.dataTypeCode,
          groupCode: 'INSPECTION_ITEM_SPEC_DATA_TYPE',
        },
        {
          field: `items[${index}].inspectionMethodCode`,
          value: item.inspectionMethodCode,
          groupCode: 'INSPECTION_ITEM_SPEC_METHOD',
        },
      ]),
    );

    const uomIds = [...new Set(items.map((i) => i.uomId).filter((v): v is number => v != null))];
    const equipmentIds = [
      ...new Set(
        items.map((i) => i.defaultInspectionEquipmentId).filter((v): v is number => v != null),
      ),
    ];
    const [uoms, equipments] = await Promise.all([
      uomIds.length === 0
        ? []
        : this.prisma.uom.findMany({ where: { uom_id: { in: uomIds } }, select: { uom_id: true } }),
      equipmentIds.length === 0
        ? []
        : this.prisma.equipment.findMany({
            where: { equipment_id: { in: equipmentIds } },
            select: { equipment_id: true },
          }),
    ]);
    const knownUoms = new Set(uoms.map((row) => Number(row.uom_id)));
    const knownEquipments = new Set(equipments.map((row) => Number(row.equipment_id)));

    const errors: ItemError[] = items.flatMap((item, index) => {
      const found: ItemError[] = [];
      if (item.uomId != null && !knownUoms.has(item.uomId)) {
        found.push(invalid(`items[${index}].uomId`, '없는 단위입니다.'));
      }
      if (
        item.defaultInspectionEquipmentId != null &&
        !knownEquipments.has(item.defaultInspectionEquipmentId)
      ) {
        found.push(invalid(`items[${index}].defaultInspectionEquipmentId`, '없는 설비입니다.'));
      }
      return found;
    });
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  }

  /** ⛔ 측정 기록이나 수집 채널이 붙은 항목은 뺄 수 없다. */
  private async assertRemovable(removed: number[]): Promise<void> {
    if (removed.length === 0) return;
    const [measured, mapped] = await Promise.all([
      this.prisma.inspection_measurement.count({
        where: { inspection_item_spec_id: { in: removed } },
      }),
      this.prisma.collection_channel.count({
        where: { inspection_item_id: { in: removed } },
      }),
    ]);
    if (measured === 0 && mapped === 0) return;
    throw itemReferenceLocked();
  }

  /** 0행이 「없다」인지 「낡았다」인지 가른다 — 화면이 받는 상태 코드가 갈린다. */
  private async assertExists(versionId: number, count: number): Promise<void> {
    if (count > 0) return;
    const exists = await this.prisma.inspection_plan_version.findUnique({
      where: { inspection_plan_version_id: versionId },
      select: { inspection_plan_version_id: true },
    });
    if (!exists) throw new NotFoundException('없는 검사기준 버전입니다.');
    assertUpdated(0);
  }
}

type ItemError = ErrorItem;

const COLLECTION_CHANNEL_ITEM_FK = 'collection_channel_inspection_item_id_fkey';

export function isCollectionChannelItemReferenceError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2003') {
    return false;
  }
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  return meta.constraint === COLLECTION_CHANNEL_ITEM_FK;
}

/** 버전 이력에서 견주지 않는 칸 — 식별자다. */
const VERSION_AUDIT_IGNORED = ['inspectionPlanVersionId', 'inspectionPlanId'];

function itemReferenceLocked(): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [
    {
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message: '측정 기록 또는 수집 채널이 연결된 검사 항목은 뺄 수 없습니다.',
    },
  ]);
}

function locked(action: string): ContractException {
  // ⛔ 400 이다 — 계약이 이 자리들에 409 를 «선언하지 않았다»(Routing 과 같다).
  return new ContractException(HttpStatus.BAD_REQUEST, [
    {
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message: `지금 상태에서는 ${action}할 수 없습니다.`,
    },
  ]);
}

function invalid(field: string, message: string): ErrorItem {
  return { scope: 'field', field, code: ERROR_CODE.INVALID, message };
}

/** 수치(NUMERIC) 항목은 단위가 필수다 — 텍스트·불리언은 선택이다. DB 는 조건부 필수를 걸지 않는다. */
function assertNumericUom(items: ItemSpecUpsert[]): void {
  const errors: ErrorItem[] = items.flatMap((item, index) =>
    item.dataTypeCode === 'NUMERIC' && item.uomId == null
      ? [{ scope: 'field', field: `items[${index}].uomId`, code: ERROR_CODE.REQUIRED, message: '수치 항목은 단위를 입력하세요.' }]
      : [],
  );
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

type VersionColumns = Omit<
  Prisma.inspection_plan_versionUncheckedCreateInput,
  'inspection_plan_id' | 'plan_version' | 'status_code' | 'effective_from' | 'effective_to'
>;

function writeData(input: VersionWrite): VersionColumns {
  return {
    sampling_method_code: input.samplingMethodCode,
    ...optional('inspection_frequency_code', input.inspectionFrequencyCode),
    ...optional('aql_value', input.aqlValue),
    ...optional('acceptance_number', input.acceptanceNumber),
    ...optional('rejection_number', input.rejectionNumber),
    ...optional('frequency_interval_value', input.frequencyIntervalValue),
    ...optional('frequency_interval_uom_code', input.frequencyIntervalUomCode),
    // ⛔ 백분율이다(0 초과 100 이하) — 비율이 아니다. 선행 마이그레이션이 CHECK 를 고쳤다.
    ...optional('sampling_ratio', input.samplingRatio),
    ...optional('sampling_qty', input.samplingQty),
    ...optional('guide_text', blankToNull(input.guideText)),
    ...optional('aql_inspection_level_code', input.aqlInspectionLevelCode),
    ...optional('inspection_method_text', blankToNull(input.inspectionMethodText)),
  } as VersionColumns;
}

/** 글 칸 — 공백만이면 비운다(null). 생략(undefined)은 그대로 둔다. */
function blankToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

const GUIDE_TEXT_MAX = 3000;

/** 계약의 maxLength 와 같다 — 엑셀 올리기처럼 계약 검사를 거치지 않는 길도 막는다. */
function assertGuideText(input: VersionWrite): void {
  if ((blankToNull(input.guideText)?.length ?? 0) > GUIDE_TEXT_MAX) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      invalid('guideText', `안내 문구는 ${GUIDE_TEXT_MAX}자까지 적을 수 있습니다.`),
    ]);
  }
}

function itemData(
  versionId: number,
  item: FilledItemSpec,
): Prisma.inspection_item_specUncheckedCreateInput {
  return {
    inspection_plan_version_id: versionId,
    sequence_no: item.sequenceNo,
    inspection_item_code: item.inspectionItemCode,
    inspection_item_name: item.inspectionItemName,
    data_type_code: item.dataTypeCode,
    measurement_count: item.measurementCount,
    required_flag: item.requiredFlag,
    automatic_judgment: item.automaticJudgment,
    ...optional('name_ko', item.nameKo),
    ...optional('name_vi', item.nameVi),
    ...optional('uom_id', item.uomId),
    ...optional('target_value', item.targetValue),
    ...optional('lower_limit', item.lowerLimit),
    ...optional('upper_limit', item.upperLimit),
    ...optional('acceptance_number', item.acceptanceNumber),
    ...optional('inspection_method_code', item.inspectionMethodCode),
    ...optional('default_inspection_equipment_id', item.defaultInspectionEquipmentId),
    ...xrfMaterialColumn(item),
  };
}

/** 복제할 항목 칸만 고른다 — id·감사 칸은 새 행이 스스로 갖는다. */
function specData(item: SpecRow): Omit<
  Prisma.inspection_item_specUncheckedCreateInput,
  'inspection_plan_version_id'
> {
  return {
    sequence_no: item.sequence_no,
    inspection_item_code: item.inspection_item_code,
    inspection_item_name: item.inspection_item_name,
    name_ko: item.name_ko,
    name_vi: item.name_vi,
    data_type_code: item.data_type_code,
    uom_id: item.uom_id,
    target_value: item.target_value,
    lower_limit: item.lower_limit,
    upper_limit: item.upper_limit,
    measurement_count: item.measurement_count,
    acceptance_number: item.acceptance_number,
    inspection_method_code: item.inspection_method_code,
    default_inspection_equipment_id: item.default_inspection_equipment_id,
    required_flag: item.required_flag,
    automatic_judgment: item.automatic_judgment,
    xrf_material_id: item.xrf_material_id,
  };
}

/** 항목코드를 채운 항목 — 저장 · 검사는 이것만 받는다. */
type FilledItemSpec = ItemSpecUpsert & { inspectionItemCode: string };

/**
 * 항목코드 — 비우면 순서로 붙인다(omf-all-around#262). 이미 저장된 항목을 비워 보내면 저장된 코드를 그대로 둔다 —
 * 순서를 바꿔도 붙은 코드가 바뀌지 않는다.
 */
function itemCodeOf(item: ItemSpecUpsert, savedCodes: ReadonlyMap<number, string>): string {
  const code = (item.inspectionItemCode ?? '').trim();
  if (code !== '') return code;
  const saved = item.inspectionItemSpecId === undefined ? undefined : savedCodes.get(item.inspectionItemSpecId);
  return saved ?? `ITEM-${String(item.sequenceNo).padStart(3, '0')}`;
}

/** 요청 안에서 먼저 본다 — DB 까지 가면 500 이고 계약은 여기에 400 을 요구한다. */
function assertItemShape(
  versionId: number,
  items: FilledItemSpec[],
  known: ReadonlySet<number>,
): void {
  const errors: ErrorItem[] = [];
  const seenSeq = new Map<number, number>();

  items.forEach((item, index) => {
    assertNotBlank([
      [`items[${index}].inspectionItemCode`, item.inspectionItemCode],
      [`items[${index}].inspectionItemName`, item.inspectionItemName],
    ]);
    if (item.inspectionPlanVersionId !== versionId) {
      errors.push(invalid(`items[${index}].inspectionPlanVersionId`, '경로의 버전과 다릅니다.'));
    }
    if (item.inspectionItemSpecId !== undefined && !known.has(item.inspectionItemSpecId)) {
      errors.push(invalid(`items[${index}].inspectionItemSpecId`, '이 버전의 항목이 아닙니다.'));
    }
    const first = seenSeq.get(item.sequenceNo);
    if (first === undefined) seenSeq.set(item.sequenceNo, index);
    else {
      errors.push({
        scope: 'field',
        field: `items[${index}].sequenceNo`,
        code: ERROR_CODE.UNIQUE_VIOLATION,
        uniqueScope: ['inspectionPlanVersionId', 'sequenceNo'],
        message: `${first + 1}번째와 같은 순서입니다.`,
      });
    }
    if (item.sequenceNo >= SEQ_PARKING_OFFSET) {
      errors.push(
        invalid(`items[${index}].sequenceNo`, `${SEQ_PARKING_OFFSET} 보다 작아야 합니다.`),
      );
    }
    // 허용 불량 수(c)가 시료 수(n) 이상이면 모든 시료가 벗어나도 합격이다 — 기준이 아니다(#211).
    if (item.acceptanceNumber != null && item.acceptanceNumber >= item.measurementCount) {
      errors.push(invalid(`items[${index}].acceptanceNumber`, '허용 불량 수는 측정 횟수보다 작아야 합니다.'));
    }
    // ck_inspection_limits — 둘 다 있을 때만 본다.
    if (item.lowerLimit != null && item.upperLimit != null && item.upperLimit < item.lowerLimit) {
      errors.push({
        scope: 'field',
        field: `items[${index}].upperLimit`,
        code: ERROR_CODE.PAIR,
        message: '상한은 하한보다 작을 수 없습니다.',
      });
    }
  });

  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function view(row: VersionRow): VersionView {
  return {
    inspectionPlanVersionId: Number(row.inspection_plan_version_id),
    inspectionPlanId: Number(row.inspection_plan_id),
    planVersion: row.plan_version,
    effectiveFrom: toDateString(row.effective_from) ?? '',
    effectiveTo: toDateString(row.effective_to),
    samplingMethodCode: row.sampling_method_code,
    aqlValue: row.aql_value === null ? null : Number(row.aql_value),
    acceptanceNumber: row.acceptance_number,
    rejectionNumber: row.rejection_number,
    inspectionFrequencyCode: row.inspection_frequency_code,
    frequencyIntervalValue:
      row.frequency_interval_value === null ? null : Number(row.frequency_interval_value),
    frequencyIntervalUomCode: row.frequency_interval_uom_code,
    statusCode: row.status_code,
    samplingRatio: row.sampling_ratio === null ? null : Number(row.sampling_ratio),
    samplingQty: row.sampling_qty === null ? null : Number(row.sampling_qty),
    guideText: row.guide_text,
    aqlInspectionLevelCode: row.aql_inspection_level_code,
    inspectionMethodText: row.inspection_method_text,
  };
}

function itemView(row: SpecRow): ItemSpecView {
  return {
    inspectionItemSpecId: Number(row.inspection_item_spec_id),
    inspectionPlanVersionId: Number(row.inspection_plan_version_id),
    sequenceNo: row.sequence_no,
    inspectionItemCode: row.inspection_item_code,
    inspectionItemName: row.inspection_item_name,
    nameKo: row.name_ko,
    nameVi: row.name_vi,
    dataTypeCode: row.data_type_code,
    uomId: row.uom_id === null ? null : Number(row.uom_id),
    targetValue: row.target_value === null ? null : Number(row.target_value),
    lowerLimit: row.lower_limit === null ? null : Number(row.lower_limit),
    upperLimit: row.upper_limit === null ? null : Number(row.upper_limit),
    measurementCount: row.measurement_count,
    acceptanceNumber: row.acceptance_number,
    inspectionMethodCode: row.inspection_method_code,
    defaultInspectionEquipmentId:
      row.default_inspection_equipment_id === null
        ? null
        : Number(row.default_inspection_equipment_id),
    requiredFlag: row.required_flag,
    automaticJudgment: row.automatic_judgment,
    xrfMaterialId: row.xrf_material_id === null ? null : Number(row.xrf_material_id),
  };
}

/** 전수검사 — 검사 수량이 의뢰 수량 그대로라 비율이 뜻이 없다(시드 `INSPECTION_SAMPLING_METHOD`). */
const FULL_INSPECTION = 'FULL_INSPECTION';

/**
 * 샘플링 방식과 샘플 기준의 짝(omf-all-around#103 · 장부 P-37 · #201 · P-141). 샘플 방식은 **비율(%) 또는 개수 중
 * 하나**로 검사 수량을 정한다 — 둘 다 있으면 어느 쪽으로 검사할지 갈리고, 전수검사에 실리면 화면과 다른 기준이 저장된다.
 * 기존 버전은 다시 저장하거나 확정할 때 걸린다.
 */
export function assertSamplingRatio(
  input: Pick<
    VersionWrite,
    'samplingMethodCode' | 'samplingRatio' | 'samplingQty' | 'aqlValue' | 'aqlInspectionLevelCode'
  >,
  options: DraftOptions = {},
): void {
  const hasRatio = input.samplingRatio != null;
  const hasQty = input.samplingQty != null;
  const fail = (field: string, code: ErrorItem['code'], message: string): never => {
    throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field, code, message }]);
  };
  if (input.samplingMethodCode === AQL_SAMPLING) {
    if (hasRatio || hasQty) {
      fail(hasRatio ? 'samplingRatio' : 'samplingQty', ERROR_CODE.INVALID, 'AQL 샘플링은 시료 수를 표로 정합니다 — 샘플 비율(%) · 개수를 넣지 않습니다.');
    }
    if (input.aqlValue == null || !isAqlValue(input.aqlValue)) {
      fail('aqlValue', input.aqlValue == null ? ERROR_CODE.REQUIRED : ERROR_CODE.INVALID, 'AQL 은 0.010~10 의 표준값 중에서 고르세요.');
    }
    if (input.aqlInspectionLevelCode == null || !isInspectionLevel(input.aqlInspectionLevelCode)) {
      fail('aqlInspectionLevelCode', input.aqlInspectionLevelCode == null ? ERROR_CODE.REQUIRED : ERROR_CODE.INVALID, 'AQL 검사 수준을 고르세요.');
    }
    return;
  }
  if (input.samplingMethodCode === FULL_INSPECTION) {
    if (hasRatio) fail('samplingRatio', ERROR_CODE.INVALID, '전수검사에는 샘플 비율(%)을 넣지 않습니다.');
    if (hasQty) fail('samplingQty', ERROR_CODE.INVALID, '전수검사에는 샘플 개수를 넣지 않습니다.');
    return;
  }
  if (hasRatio && hasQty) fail('samplingQty', ERROR_CODE.INVALID, '샘플 비율(%)과 샘플 개수 중 하나만 입력하세요.');
  if (!hasRatio && !hasQty && options.allowMissingRatio !== true) {
    fail('samplingRatio', ERROR_CODE.REQUIRED, '샘플링 방식이면 샘플 비율(%) 또는 샘플 개수를 입력하세요.');
  }
}
