import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { filter } from '../../common/master';
import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { TerminalQualityReadScope, terminalInspectionRequestWhere } from '../terminal-access/terminal-quality-read-scope';
import { InspectionAqlPlanView, inspectionAqlPlan } from './inspection-aql-plan';
import { InspectionGuideView, inspectionGuides } from './inspection-guide';
import { inspectionHistoryPage, inspectionHistoryPeriod, inspectionHistorySearchWhere, lastJudgments } from './inspection-request-history';
import { InspectionRequestDisplay, inspectionRequestDisplays } from './inspection-request-display';
import { FOUR_M_CHANGE_INCLUDE, InspectionRequestRow, InspectionRequestView, inspectionRequestView } from './inspection-request-view';
import { InboundLotRequestDetailView, inboundLotRequestDetail, inboundLotSummaries } from './iqc-request-detail';
import { TransferArrivalSummary, transferArrivalRequestDetail, transferArrivalSummaries } from './transfer-arrival-request-view';
import { lotOqcListJudgments, lotOqcRequestDetail } from './lot-oqc-request';
import { ManualLinkView, manualLinkViews, manualRequestDetail } from './manual-request-detail';
import { oqcClearedRequestIds } from './oqc-cleared-requests';
import type { LotOqcBlockedCode } from './lot-oqc-rules';
import { OQC } from './oqc-lot-result';
import { OqcWorkState, OqcWorkStateCounts, assertOqcWorkState, oqcWorkPage } from './oqc-work-state';
import { OqcRequestDetailView, OqcRequestSummary, oqcListSummaries, oqcRequestDetail } from './oqc-request-detail';

/** 조회 2건(I-19 PR ②). */
export interface InspectionRequestListQuery {
  inspectionTypeCode?: string;
  /** 대상 유형 — MANUAL 이면 수동 등록 건만(사용자 결정 2026-12-15). */
  targetTypeCode?: string;
  statusCode?: string;
  /** 확정된 종합 판정(omf-all-around#356) — 확정 전 의뢰는 판정이 비어 빠진다. */
  overallJudgmentCode?: string;
  pendingOnly?: boolean;
  itemId?: number;
  supplierId?: number;
  lotId?: number;
  /** 입하 LOT(피처 005 §8) — 그 입하 LOT 의 IQC 요청(마감 취소로 무효가 된 옛 요청 포함). */
  inboundLotId?: number;
  /** LOT 의 공장(omf-all-around#211 · 장부 P-155) — 부품 공장 IQC 화면이 OA 공장 LOT 을 빼고 본다. */
  plantId?: number;
  /** 공장 여럿 — 관리웹 메뉴 배지의 IQC 건수만 쓴다(목록 계약에는 없다). */
  plantIds?: number[];
  workOrderId?: number;
  /**
   * 의뢰 시각 반열림 구간 `[from, to)`(omf-all-around#205) — 부품 IQC 화면의 「오늘 입고」. 공장 하루의 경계는 화면이 공장
   * 시간대로 셈해 시각(오프셋 포함)으로 보낸다 — 서버가 UTC 날짜로 자르면 베트남 공장의 아침 7시 전 입고가 전날로 빠진다.
   */
  requestedAtFrom?: string;
  requestedAtTo?: string;
  /** POP 「검사 이력」(P-04-10 · 사용자 결정 2026-12-09) — 마지막 검사 시각이 `[inspectedFrom, inspectedTo)` 안인 OQC 의뢰를 최신순으로. */
  inspectionHistory?: boolean;
  inspectedFrom?: string;
  inspectedTo?: string;
  /** POP OQC 「대기」·「완료」(P-04-06 · 사용자 승인 2026-12-26). */
  oqcWorkState?: OqcWorkState;
  q?: string;
  page?: number;
  size?: number;
}

/** ⭐ 정의를 값으로 못박은 파생 축(계약) — `pendingOnly=true` ⇔ 이 2값. */
const PENDING_STATUS_CODES = ['REQUESTED', 'IN_PROGRESS'];
const IQC = 'IQC';

/** 계약에 `sort` 가 없다 — 검사 대기 큐라 「오래 기다린 것부터」로 서버가 고정한다(§4-1). */
const ORDER_BY: Prisma.inspection_requestOrderByWithRelationInput[] = [
  { requested_at: 'asc' },
  { inspection_request_id: 'asc' },
];

/** 상세 조회 — 목록 줄에 안내 문구(omf-all-around#252) · AQL 시료 계획(#264)과 입하 LOT 검사의 LOT·결과 목록(피처 005 §8)을 더한다. */
export type InspectionRequestDetailView = InspectionRequestView & {
  inspectionGuides?: InspectionGuideView[];
  aqlPlan?: InspectionAqlPlanView;
} & Partial<InboundLotRequestDetailView> & Partial<Omit<OqcRequestDetailView, 'lots'>> & { lots?: unknown[] } & InspectionRequestDisplay & Partial<TransferArrivalSummary>
  & Partial<ManualLinkView> & { lotOqcJudgmentCode?: string; lotOqcBlockedCode?: LotOqcBlockedCode };

/** 목록 행 — 출하 OQC 새 흐름 의뢰는 지시서 번호·피킹 LOT 수·LOT 판정 수를 더한다(피처 010). */
export type InspectionRequestListRow = InspectionRequestView & Partial<OqcRequestSummary> & InspectionRequestDisplay & Partial<ManualLinkView> & Partial<TransferArrivalSummary>
  & { lastInspectedAt?: string; lastJudgmentCode?: string | null; lotOqcJudgmentCode?: string };

interface RequestPage {
  rows: InspectionRequestRow[];
  total: number;
  lastInspectedAt?: Map<bigint, Date | null>;
  workStateCounts?: OqcWorkStateCounts;
}

@Injectable()
export class InspectionRequestService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InspectionRequestListQuery, scope?: TerminalQualityReadScope): Promise<PagedResponse<InspectionRequestListRow> & { workStateCounts?: OqcWorkStateCounts }> {
    const page = pageRequest(query);
    assertOqcWorkState(query);
    const period = inspectionHistoryPeriod(query, instantOf('inspectedFrom', query.inspectedFrom), instantOf('inspectedTo', query.inspectedTo));
    const { rows, total, lastInspectedAt, workStateCounts }: RequestPage = period === null ? await this.queue(query, scope, page) : await inspectionHistoryPage(this.prisma, {
      // 이력의 검색어는 지시서·LOT 번호까지 본다 — 의뢰 번호만 보는 큐의 `q` 조건은 뺀다.
      AND: [await inspectionRequestListWhere(this.prisma, { ...query, q: undefined }, scope), await inspectionHistorySearchWhere(this.prisma, query.q)],
    }, period, page);
    const [levels, inboundLots, oqc, displays, manual, lotOqc, arrivals] = await Promise.all([
      iqcInspectionLevels(this.prisma, rows), inboundLotSummaries(this.prisma, rows), oqcListSummaries(this.prisma, rows),
      inspectionRequestDisplays(this.prisma, rows), manualLinkViews(this.prisma, rows),
      lotOqcListJudgments(this.prisma, rows), transferArrivalSummaries(this.prisma, rows),
    ]);
    const judgments = period === null ? undefined
      : await lastJudgments(this.prisma, rows.filter((_, index) => oqc[index] === undefined).map((row) => row.inspection_request_id));
    const response = pagedResponse(rows.map((row, index) => ({
      // 도착 검사의 공급사는 묶인 LOT 의 원래 공급사다 — 표시 칸(의뢰 행 기준 · 늘 null)을 덮는다.
      ...inspectionRequestView(row, levels[index], inboundLots[index] ?? arrivals[index]), ...oqc[index], ...lotOqc[index], ...displays[index], ...arrivals[index],
      // 수동 등록 — 연결은 수동 표에 있어 표시 칸을 덮는다(상세와 같다).
      ...manual.get(row.inspection_request_id),
      ...(lastInspectedAt === undefined ? {} : { lastInspectedAt: lastInspectedAt.get(row.inspection_request_id)?.toISOString() }),
      ...(judgments === undefined || oqc[index] !== undefined ? {} : { lastJudgmentCode: judgments.get(row.inspection_request_id) ?? null }),
    })), total, page);
    return workStateCounts === undefined ? response : { ...response, workStateCounts };
  }

  private async queue(query: InspectionRequestListQuery, scope: TerminalQualityReadScope | undefined, page: { skip: number; take: number }): Promise<RequestPage> {
    if (query.oqcWorkState !== undefined) {
      const [open, completed] = await Promise.all([
        inspectionRequestListWhere(this.prisma, { ...query, pendingOnly: true }, scope),
        inspectionRequestListWhere(this.prisma, { ...query, statusCode: 'COMPLETED' }, scope),
      ]);
      return oqcWorkPage(this.prisma, { open, completed }, query.oqcWorkState, page);
    }
    const where = await inspectionRequestListWhere(this.prisma, query, scope);
    const [rows, total] = await Promise.all([
      this.prisma.inspection_request.findMany({
        where, orderBy: ORDER_BY, skip: page.skip, take: page.take, include: FOUR_M_CHANGE_INCLUDE,
      }),
      this.prisma.inspection_request.count({ where }),
    ]);
    return { rows, total };
  }

  async detail(inspectionRequestId: number, scope?: TerminalQualityReadScope): Promise<InspectionRequestDetailView> {
    const byId: Prisma.inspection_requestWhereInput = { inspection_request_id: inspectionRequestId };
    const row = await this.prisma.inspection_request.findFirst({
      where: scope === undefined ? byId : { AND: [byId, await terminalInspectionRequestWhere(this.prisma, scope)] },
      include: FOUR_M_CHANGE_INCLUDE,
    });
    if (!row) throw new NotFoundException('없는 검사 의뢰입니다.');
    const [[level], [inboundLot], inbound, oqc, [display], manual, lotOqc, [arrival], arrivalDetail] = await Promise.all([
      iqcInspectionLevels(this.prisma, [row]), inboundLotSummaries(this.prisma, [row]), inboundLotRequestDetail(this.prisma, row),
      oqcRequestDetail(this.prisma, row), inspectionRequestDisplays(this.prisma, [row]), manualRequestDetail(this.prisma, row),
      lotOqcRequestDetail(this.prisma, row), transferArrivalSummaries(this.prisma, [row]), transferArrivalRequestDetail(this.prisma, row),
    ]);
    // 안내 문구는 상세에만 싣는다 — 목록 줄마다 기준을 읽지 않는다(omf-all-around#252).
    const [guides, aqlPlan] = await Promise.all([
      inspectionGuides(this.prisma, row),
      inspectionAqlPlan(this.prisma, row),
    ]);
    return {
      ...inspectionRequestView(row, level, inboundLot ?? arrival),
      ...(guides.length === 0 ? {} : { inspectionGuides: guides }),
      ...(aqlPlan === null ? {} : { aqlPlan }),
      ...inbound,
      ...oqc,
      ...lotOqc,
      ...display,
      ...arrival,
      ...arrivalDetail,
      // 수동 등록 — 연결은 수동 표에 있어 표시 칸을 덮는다(사용자 결정 2026-12-15).
      ...manual,
    };
  }
}

/**
 * IQC 의뢰의 검사 수준(#64 · 장부 P-87). 확정 때 기록한 값이 있으면 그것(그 LOT 을 검사한 수준)이고, 아직 대기·진행이면
 * 품목의 현재 수준이다. 수준 미설정 품목·IQC 밖 의뢰·기록 없이 끝난 의뢰는 비운다 — 지금 수준을 지난 검사에 붙이지 않는다.
 */
async function iqcInspectionLevels(
  prisma: PrismaService,
  rows: readonly { inspection_type_code: string; status_code: string; item_id: bigint; inspection_level_code: string | null }[],
): Promise<(string | undefined)[]> {
  const isCurrent = (row: (typeof rows)[number]) =>
    row.inspection_type_code === IQC && row.inspection_level_code === null && PENDING_STATUS_CODES.includes(row.status_code);
  const itemIds = [...new Set(rows.filter(isCurrent).map((row) => row.item_id))];
  const levels =
    itemIds.length === 0
      ? []
      : await prisma.item_inspection_level.findMany({
          where: { item_id: { in: itemIds } },
          select: { item_id: true, inspection_level_code: true },
        });
  const byItem = new Map(levels.map((level) => [level.item_id, level.inspection_level_code]));
  return rows.map((row) => {
    if (row.inspection_type_code !== IQC) return undefined;
    return row.inspection_level_code ?? (isCurrent(row) ? byItem.get(row.item_id) : undefined);
  });
}

function buildWhere(query: InspectionRequestListQuery): Prisma.inspection_requestWhereInput {
  return {
    ...(query.inspectionTypeCode === undefined ? {} : { inspection_type_code: query.inspectionTypeCode }),
    ...(query.targetTypeCode === undefined ? {} : { target_type_code: query.targetTypeCode }),
    ...filter('item_id', query.itemId),
    ...filter('inbound_lot_id', query.inboundLotId),
    // 상태(`AND`)·공급사·공장(둘 다 `lot`)·LOT·W/O(수동 표 갈래) 조건은 펼치면 서로 덮는다 — AND 하나로 묶는다.
    AND: [
      lotWhere(query.lotId),
      workOrderWhere(query.workOrderId),
      statusWhere(query),
      supplierWhere(query.supplierId),
      plantWhere(query.plantIds ?? query.plantId),
      requestedAtWhere(query),
    ],
    // ⛔ 범위는 `inspection_request_no` «하나»다 — 공급사·품목은 훑지 않는다(계약).
    ...(query.q === undefined ? {} : { inspection_request_no: { contains: query.q, mode: Prisma.QueryMode.insensitive } }),
  };
}

/**
 * ⭐ #286 M-1 — `pendingOnly` 와 `statusCode` 를 **AND** 로 묶는다. 형제
 * `approval-request.service.ts:148,154` 와 같은 모양 — 예전엔 `pendingOnly=true` 가
 * `statusCode` 를 조용히 삼켰다(`pendingOnly=true&statusCode=IN_PROGRESS` 가 `statusCode` 를
 * 무시하고 REQUESTED·IN_PROGRESS 둘 다 돌려줬다).
 */
function statusWhere(query: InspectionRequestListQuery): Prisma.inspection_requestWhereInput {
  const conditions: Prisma.inspection_requestWhereInput[] = [];
  if (query.pendingOnly === true) conditions.push({ status_code: { in: PENDING_STATUS_CODES } });
  if (query.statusCode !== undefined) conditions.push({ status_code: query.statusCode });
  return conditions.length === 0 ? {} : { AND: conditions };
}

/**
 * ⚠ `lot.source_type_code`/`source_id` 다형 참조가 아니라 `inbound_receipt_line.lot_id`
 * 역방향 관계로 잇는다 — 계약이 「2단 조인」이라 적은 자리를 물리가 이 관계로 한 번에 준다
 * (§4-1 · `lot.inbound_receipt_line[]`).
 */
function supplierWhere(supplierId: number | undefined): Prisma.inspection_requestWhereInput {
  if (supplierId === undefined) return {};
  return {
    OR: [
      { lot: { inbound_receipt_line: { some: { inbound_receipt: { supplier_id: supplierId } } } } },
      // 입하 LOT 요청(`lot_id` 없음)은 입하 LOT 이 공급사를 갖는다(피처 005).
      { inbound_lot: { supplier_id: supplierId } },
      // 수동 등록 건은 연결한 공급사다(사용자 결정 2026-12-15).
      { inspection_request_manual: { supplier_id: supplierId } },
      // 도착 검사는 묶인 LOT 의 원래 공급사다(사용자 결정 2026-12-25).
      { inspection_request_lot: { some: { lot: { inbound_lot: { supplier_id: supplierId } } } } },
    ],
  };
}

function plantWhere(plants: number | number[] | undefined): Prisma.inspection_requestWhereInput {
  if (plants === undefined) return {};
  const plant_id = typeof plants === 'number' ? plants : { in: plants };
  // 수동 등록 건은 연결한 LOT 의 공장이다 — LOT 없이 등록한 건은 공장을 몰라 공장 조건에 안 걸린다(LOT 없는 옛 의뢰와 같다).
  return {
    OR: [
      { lot: { plant_id } }, { inbound_lot: { plant_id } }, { inspection_request_manual: { lot: { plant_id } } },
      // 도착 검사는 받는 공장의 일이다 — LOT 이 뒤에 다른 공장으로 가도 바뀌지 않게 도착 창고의 공장으로 본다.
      { stock_transfer: { warehouse_stock_transfer_to_warehouse_idTowarehouse: { plant_id } } },
    ],
  };
}

/** 수동 등록 건은 W/O 가 수동 표에 있다 — 의뢰 행의 칸을 비워 둔 것은 실적 등록의 PQC 확인이 수동 건을 안 보게 하려는 것이다. */
function workOrderWhere(workOrderId: number | undefined): Prisma.inspection_requestWhereInput {
  if (workOrderId === undefined) return {};
  return { OR: [{ work_order_id: workOrderId }, { inspection_request_manual: { work_order_id: workOrderId } }] };
}

/**
 * 「그 LOT 의 요청」 — 옛 요청은 `lot_id`, 입하 LOT 요청은 그 입하 LOT 의 자재 관리 LOT 에 든 것(피처 005).
 * ⛔ 두 번째 갈래는 `lot_id` 가 빈 요청만 — 이전된 옛 요청까지 입하 LOT 로 찾으면 옛 선별 자식 LOT 이 부모의 요청을 끌어온다.
 */
function lotWhere(lotId: number | undefined): Prisma.inspection_requestWhereInput {
  if (lotId === undefined) return {};
  return {
    OR: [
      { lot_id: BigInt(lotId) },
      { lot_id: null, inbound_lot: { lot: { some: { lot_id: BigInt(lotId) } } } },
      { inspection_request_manual: { lot_id: BigInt(lotId) } },
      { inspection_request_lot: { some: { lot_id: BigInt(lotId) } } },
    ],
  };
}

function requestedAtWhere(query: InspectionRequestListQuery): Prisma.inspection_requestWhereInput {
  const from = instantOf('requestedAtFrom', query.requestedAtFrom);
  const to = instantOf('requestedAtTo', query.requestedAtTo);
  if (from === undefined && to === undefined) return {};
  return { requested_at: { ...(from === undefined ? {} : { gte: from }), ...(to === undefined ? {} : { lt: to }) } };
}

/**
 * 확정된 종합 판정(omf-all-around#356). 의뢰에 판정이 적히는 것은 입하 LOT IQC · 출하 OQC 새 흐름뿐이고(확정 때 서버가 적는다),
 * PQC · 옛 OQC 는 결과 단위로 확정해 판정이 결과에만 있다 — 그 의뢰는 완료이면서 마지막(회차가 가장 큰) 확정 결과의 판정으로 본다.
 */
async function judgmentWhere(prisma: PrismaService, code: string): Promise<Prisma.inspection_requestWhereInput> {
  const lastConfirmed = await prisma.$queryRaw<{ id: bigint }[]>`
    SELECT inspection_request_id AS id FROM (
      SELECT DISTINCT ON (res.inspection_request_id) res.inspection_request_id, res.overall_judgment_code
      FROM quality.inspection_result res
      JOIN quality.inspection_request req ON req.inspection_request_id = res.inspection_request_id
       AND req.overall_judgment_code IS NULL AND req.status_code = 'COMPLETED'
      WHERE res.status_code = 'CONFIRMED'
      ORDER BY res.inspection_request_id, res.inspection_round DESC
    ) last WHERE overall_judgment_code = ${code}`;
  return {
    OR: [
      { overall_judgment_code: code },
      { overall_judgment_code: null, status_code: 'COMPLETED', inspection_request_id: { in: lastConfirmed.map((row) => row.id) } },
    ],
  };
}

/** 오프셋이 붙은 시각만 받는다 — 오프셋 없는 글자는 어느 시간대인지 몰라 400 이다. */
function instantOf(field: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value) || Number.isNaN(parsed.getTime())) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      { scope: 'field', field, code: ERROR_CODE.INVALID, message: '시간대가 붙은 시각(예: 2026-10-30T00:00:00+07:00)이어야 합니다.' },
    ]);
  }
  return parsed;
}

/** 검사 의뢰 목록의 조건 + 단말 범위 — 단말 작업 수(POP OQC)가 같은 함수로 센다(omf-all-around#190). */
export async function inspectionRequestListWhere(
  prisma: PrismaService,
  query: InspectionRequestListQuery,
  scope?: TerminalQualityReadScope,
): Promise<Prisma.inspection_requestWhereInput> {
  const where = buildWhere(query);
  if (query.overallJudgmentCode !== undefined) where.AND = [...(where.AND as Prisma.inspection_requestWhereInput[]), await judgmentWhere(prisma, query.overallJudgmentCode)];
  if (query.pendingOnly === true && query.inspectionTypeCode === OQC) {
    where.AND = [...(where.AND as Prisma.inspection_requestWhereInput[]), { inspection_request_id: { notIn: await oqcClearedRequestIds(prisma) } }];
  }
  return scope === undefined ? where : { AND: [where, await terminalInspectionRequestWhere(prisma, scope)] };
}
