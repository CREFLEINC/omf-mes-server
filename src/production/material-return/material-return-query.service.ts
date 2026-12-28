import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { PUTAWAY_STAGING, filter } from '../../common/master';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { byWorkOrder } from '../../core/material-issue/work-order-issues';
import { VERDICT_MESSAGES } from '../../logistics/putaway-direct/location-verdict';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { unprintedSplitLotIds } from '../../logistics/split-material-lot/split-material-lot-query.service';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { FinalCloseProbe } from './final-close';
import {
  MATERIAL_RETURN_LINE_INCLUDE,
  MaterialReturnView,
  materialReturnView,
} from './material-return-view';
import { RETURN_MESSAGES } from './material-return.constants';
import { WorkOrderIssue, fieldReturnPending, issueCandidates, latestWorkOrderIssues } from './return-attribution';
import { loadReturnLots } from './return-lots';
import { lotReturnRoom } from './return-room';
import { ReturnRooms, loadItemRooms } from './return-room-load';
import { OpenReturnLot, WorkOrderRow, returnWorkOrderLots, returnWorkOrders, unprintedFirst } from './return-work-orders';

export interface MaterialReturnWorkOrderQuery {
  q?: string; plantId?: number; page?: number; size?: number; scope?: 'fieldReturn';
  lastIssuedDateFrom?: string; lastIssuedDateTo?: string;
  /** 그 창고에서 나간 LOT 만 — PDA 가 자기 창고를 보낸다. */
  issueWarehouseId?: number;
  /** W/O 마다 자재 LOT 도 싣는다 — PDA 반납 입고가 W/O 마다 따로 묻지 않게(사용자 결정 2026-12-26). */
  withLots?: boolean;
}

const warehouseOf = (issueWarehouseId: number | undefined): bigint | undefined => (issueWarehouseId === undefined ? undefined : BigInt(issueWarehouseId));

interface ItemRef { itemId: number; itemCode: string; itemName: string }

interface LotFact {
  lot_id: bigint; lot_no: string;
  item: { item_id: bigint; item_code: string; item_name: string; erp_spec: string | null };
  uom: { uom_id: bigint; uom_code: string; decimal_scale: number };
}

/** 계약 `MaterialReturnWorkOrder`(§2). */
export interface MaterialReturnWorkOrder {
  workOrderId: number; workOrderNo: string; item: ItemRef; processName: string | null; lineName: string | null;
  /** 베트남어 화면이 한국어 이름 대신 보인다 — 없으면 null 이고 화면이 한국어 이름을 쓴다. */
  processNameVi: string | null; lineNameVi: string | null;
  lastIssuedAt: string; finalized: boolean; returnableLotCount: number; unprintedLotCount: number;
  /** 나간 자재 요약 — 가장 최근 출고 LOT 의 자재 품목 + 나머지 자재 품목 수. */
  returnableMaterial: { item: ItemRef; otherItemCount: number };
  lots?: MaterialReturnWorkOrderLot[];
}

/** 계약 `MaterialReturnWorkOrderLot`(§3). */
export interface MaterialReturnWorkOrderLot {
  lotId: number; lotNo: string; item: ItemRef & { itemSpec: string | null }; uom: { uomId: number; uomCode: string; decimalScale: number };
  goodsIssueLineId: number; issuedAt: string; issueQty: number; returnableQty: number; suggestedQty: number; fieldReturnPendingQty: number; labelUnprinted: boolean;
}

/** 계약 `MaterialReturnLotLookup`(§1). */
export interface MaterialReturnLotLookup {
  lotId: number;
  lotNo: string;
  item: ItemRef & { itemSpec: string | null };
  uom: { uomId: number; uomCode: string; decimalScale: number };
  returnableQty: number;
  /** 남은 양 참고값 — 실적으로 쓴 양을 뺀 남은 양(허용 % 없이). 화면은 안내로만 보이고 수량 칸을 채우지 않는다. `returnableQty` 는 허용 % 를 더한 받는 상한이다. */
  suggestedQty: number; fieldReturnPendingQty: number;
  workOrder: { workOrderId: number; workOrderNo: string; finalized: boolean };
  issueWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string };
  labelUnprinted: boolean;
}

/** 계약 `MaterialReturnLocationLookup` — 받는 위치(PDA 스캔)와 그 생산창고. */
export interface MaterialReturnLocationLookup {
  locationId: number;
  locationCode: string;
  locationName: string;
  warehouse: { warehouseId: number; warehouseCode: string; warehouseName: string };
}

/** 계약 질의 6 전건 — 필수는 하나도 없다. 형·기본값은 `@Contract` 가드가 이미 맞춰 둔다. */
export interface MaterialReturnListQuery {
  workOrderId?: unknown;
  statusCode?: string;
  requestedFrom?: string;
  requestedTo?: string;
  page?: number;
  size?: number;
}

/** 정렬 키가 계약에 **없다** ⇒ 서버가 고정한다(§5-1 과 같은 근거 · 동률은 PK 로 닫는다). */
export const MATERIAL_RETURN_ORDER_BY: Prisma.material_returnOrderByWithRelationInput[] = [
  { requested_at: 'desc' },
  { material_return_id: 'desc' },
];

/** 기간 없는 W/O 찾기가 먼저 보는 최근 일수 — 여기서 다 못 채우면 전부 읽는다. */
const RECENT_DAYS = [7, 28, 112, 448];
/** W/O 를 이만큼도 보지 않았으면 끝까지 읽는다. */
export const COUNT_ALL_UNDER = 1_000;

interface OpenWorkOrder { row: WorkOrderRow; lots: MaterialReturnWorkOrderLot[] }

/** 실적으로 다 쓴 LOT 을 뺀 «남은» LOT 의 최근 출고 시각 — 줄 세우기 · 기간이 화면에 보이는 이 값을 쓴다. */
const lastIssuedAt = (lots: readonly MaterialReturnWorkOrderLot[]): string => lots.reduce((max, lot) => (lot.issuedAt > max ? lot.issuedAt : max), '');

/** 반납 조회 — 목록·단건(I-10 PR ① · ETag·403 미선언)과 반납 입고 LOT 조회(피처 019 §1). */
@Injectable()
export class MaterialReturnQueryService {
  constructor(private readonly prisma: PrismaService, private readonly finalClose: FinalCloseProbe) {}

  /** PDA 반납 입고 — fieldReturn 목록에서 미입고량이 남은 LOT을 쪽 나누기 전에 센다. */
  async fieldReturnLotCount(plantId: bigint, warehouseId: bigint | null): Promise<number> {
    const { open } = await this.openWorkOrders(plantId, {
      scope: 'fieldReturn', withLots: true, issueWarehouseId: warehouseId === null ? undefined : Number(warehouseId),
    }, {}, () => true);
    return open.reduce((count, order) => count + order.lots.length, 0);
  }

  /**
   * LOT 스캔(§1) — 반납할 수 있으면 품목·반납 가능 양·귀속될 W/O·출고 생산창고. `plantId` 가 있으면(단말) 그 공장 LOT 만 찾는다.
   * 없으면 404, 반납 대상이 아니면 400 NOT_RETURNABLE, 남은 양이 없으면 400 NOTHING_TO_RETURN — 화면은 문구를 그대로 보인다.
   */
  /**
   * W/O 로 찾기 목록(§2) — 최종 마감 W/O 도 `finalized` 로 보인다.
   * ⭐ W/O 의 자재 LOT(§3)과 같은 셈으로 거른다(#489) — 실적으로 다 써서 받는 상한이 0 인 LOT 만 남은 W/O 는 빠지고,
   *    LOT 수·미발행 수·나간 자재 요약도 그 LOT 들로 센다. 거른 뒤에 쪽을 나눈다.
   */
  async workOrders(plantId: bigint | null, query: MaterialReturnWorkOrderQuery): Promise<PagedResponse<MaterialReturnWorkOrder>> {
    const page = pageRequest(query);
    const { open, more } = await this.recentWorkOrders(plantId, query, page.skip + page.take);
    const shown = open.slice(page.skip, page.skip + page.take);
    const finalized = await this.finalClose.finalizedWorkOrders(this.prisma, shown.map(({ row }) => row.work_order_id));
    const items = shown.map(({ row, lots }) => {
      // 나간 자재 요약 — 가장 최근 출고 LOT 의 자재 품목(같으면 품목 코드 오름차순 첫 품목)과 서로 다른 자재 품목 수.
      const top = [...lots].sort((a, b) => b.issuedAt.localeCompare(a.issuedAt) || a.item.itemCode.localeCompare(b.item.itemCode))[0];
      return {
        workOrderId: Number(row.work_order_id), workOrderNo: row.work_order_no,
        item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name },
        processName: row.process_name, lineName: row.line_name, processNameVi: row.process_name_vi, lineNameVi: row.line_name_vi,
        lastIssuedAt: lastIssuedAt(lots),
        finalized: finalized.has(row.work_order_id), returnableLotCount: lots.length,
        unprintedLotCount: lots.filter((lot) => lot.labelUnprinted).length,
        returnableMaterial: { item: { itemId: top.item.itemId, itemCode: top.item.itemCode, itemName: top.item.itemName }, otherItemCount: new Set(lots.map((lot) => lot.item.itemId)).size - 1 },
        ...(query.withLots === true ? { lots } : {}),
      };
    });
    const response = pagedResponse(items, open.length, page);
    return more ? { items, page: { ...response.page, totalCapped: true } } : response;
  }

  /**
   * 조건이 없거나 번호뿐이면 최근 출고부터 기간을 넓혀 가며 읽고, 볼 쪽이 차면 멈춘다 — 화면은 최근 몇십 건만 보는데 한 해 치 W/O 를 모두 셀 까닭이 없다.
   * 맞는 W/O 나 살펴본 W/O 가 `COUNT_ALL_UNDER` 건이 안 되면 끝까지 읽어 전체 건수를 그대로 낸다. `more` 는 멈춰서 더 있을 수 있다는 뜻이다.
   */
  private async recentWorkOrders(plantId: bigint | null, query: MaterialReturnWorkOrderQuery, need: number): Promise<{ open: OpenWorkOrder[]; more: boolean }> {
    const noPeriod = query.scope === undefined && query.lastIssuedDateFrom === undefined && query.lastIssuedDateTo === undefined;
    const no = query.q?.trim();
    if (noPeriod && (await this.prisma.work_order.count({ where: no ? { work_order_no: { contains: no, mode: 'insensitive' } } : {}, take: COUNT_ALL_UNDER })) >= COUNT_ALL_UNDER) {
      for (const days of RECENT_DAYS) {
        const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
        const { open, seen } = await this.openWorkOrders(plantId, query, { from }, (issuedAt) => issuedAt >= from);
        if (seen >= COUNT_ALL_UNDER && open.length > need) return { open, more: true };
      }
    }
    const { lastIssuedDateFrom: from, lastIssuedDateTo: to } = query;
    return { open: (await this.openWorkOrders(plantId, query, { from, to }, await this.issuedPeriod(plantId, query))).open, more: false };
  }

  /** 기간 안에 마지막으로 출고된 W/O 를 최근 순으로 — `seen` 은 품목 여지를 센 W/O 수. */
  private async openWorkOrders(
    plantId: bigint | null, query: MaterialReturnWorkOrderQuery, period: { from?: string; to?: string }, inPeriod: (issuedAt: string) => boolean,
  ): Promise<{ open: OpenWorkOrder[]; seen: number }> {
    const { rows, lots: candidates, unprinted } = await returnWorkOrders(this.prisma, plantId, {
      q: query.q?.trim(), issueWarehouseId: warehouseOf(query.issueWarehouseId), scope: query.scope, issuedFrom: period.from, issuedTo: period.to,
    });
    // 기간 안에 나간 LOT 이 하나도 없는 W/O 는 먼저 뺀다 — 남는 LOT 의 최근 출고 시각이 기간 안일 수 없다.
    const recent = new Set(candidates.filter((lot) => inPeriod(lot.issued_at.toISOString())).map((lot) => lot.work_order_id));
    const lots = candidates.filter((lot) => recent.has(lot.work_order_id));
    const facts = await this.lotFacts(lots.map((lot) => lot.lot_id));
    const issues = query.scope === 'fieldReturn' || query.withLots === true ? await this.issuesByLine(lots) : undefined;
    const lotsOf = byWorkOrder(unprintedFirst(lots, unprinted), (lot) => lot);
    const rooms = await this.roomsOf(lots, facts);
    const open = rows.filter((row) => recent.has(row.work_order_id))
      .map((row) => ({ row, lots: this.returnableLots(row.work_order_id, lotsOf.get(row.work_order_id) ?? [], facts, rooms, unprinted, issues, query.scope) }))
      .filter((entry) => entry.lots.length > 0 && inPeriod(lastIssuedAt(entry.lots)));
    // 같으면 W/O id 역순.
    open.sort((a, b) => lastIssuedAt(b.lots).localeCompare(lastIssuedAt(a.lots)) || (a.row.work_order_id < b.row.work_order_id ? 1 : -1));
    return { open, seen: recent.size };
  }

  /** 최근 출고 기간(양 끝 포함) — 공장 현지 날짜로 본다. */
  private async issuedPeriod(plantId: bigint | null, { lastIssuedDateFrom: from, lastIssuedDateTo: to }: MaterialReturnWorkOrderQuery): Promise<(issuedAt: string) => boolean> {
    if (from === undefined && to === undefined) return () => true;
    if (plantId === null) throw one(field('plantId', ERROR_CODE.REQUIRED, '기간 조건은 공장을 함께 보내야 합니다.'));
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    return (issuedAt) => {
      const day = localDate(new Date(issuedAt), plant?.timezone_code ?? 'UTC');
      return (from === undefined || from <= day) && (to === undefined || day <= to);
    };
  }

  /** W/O 의 자재 LOT(§3) — 없는 W/O(단말이면 단말 공장 밖 라인의 W/O 도)는 404. */
  async workOrderLots(
    plantId: bigint | null, workOrderId: number, scope?: 'fieldReturn', issueWarehouseId?: number,
  ): Promise<{ items: MaterialReturnWorkOrderLot[] }> {
    const workOrder = await this.prisma.work_order.findUnique({
      where: { work_order_id: BigInt(workOrderId) }, select: { production_line: { select: { plant_id: true } } },
    });
    if (workOrder === null || (plantId !== null && workOrder.production_line !== null && workOrder.production_line.plant_id !== plantId)) {
      throw new NotFoundException('W/O 를 찾을 수 없습니다.');
    }
    const { lots, unprinted } = await returnWorkOrderLots(this.prisma, plantId, BigInt(workOrderId), warehouseOf(issueWarehouseId));
    const facts = await this.lotFacts(lots.map((lot) => lot.lot_id));
    const issues = await this.issuesByLine(lots);
    return { items: this.returnableLots(BigInt(workOrderId), lots, facts, await this.roomsOf(lots, facts), unprinted, issues, scope) };
  }

  private async issuesByLine(lots: readonly OpenReturnLot[]): Promise<Map<bigint, WorkOrderIssue>> {
    const issues = latestWorkOrderIssues(await issueCandidates(this.prisma, lots.map((lot) => lot.lot_id)));
    return new Map([...issues.values()].map((issue) => [issue.goodsIssueLineId, issue]));
  }

  private async lotFacts(lotIds: readonly bigint[]): Promise<Map<bigint, LotFact>> {
    const facts = lotIds.length === 0 ? [] : await this.prisma.lot.findMany({
      where: { lot_id: { in: [...lotIds] } },
      select: { lot_id: true, lot_no: true, item: { select: { item_id: true, item_code: true, item_name: true, erp_spec: true } }, uom: { select: { uom_id: true, uom_code: true, decimal_scale: true } } },
    });
    return new Map(facts.map((lot) => [lot.lot_id, lot]));
  }

  /** 품목 여지(실적으로 쓴 양)를 W/O 전부에 한 번에 센다(#489). */
  private roomsOf(lots: readonly OpenReturnLot[], facts: ReadonlyMap<bigint, LotFact>): Promise<Map<bigint, ReturnRooms>> {
    return loadItemRooms(this.prisma, byWorkOrder(lots, (lot) => factOf(facts, lot.lot_id).item.item_id));
  }

  /** W/O 가 가진 LOT 을 품목 여지로 잘라 낸다 — 실적으로 다 쓴 LOT 은 뺀다(고르면 반납할 양이 0 이다). */
  private returnableLots(
    workOrderId: bigint, lots: readonly OpenReturnLot[], facts: ReadonlyMap<bigint, LotFact>, roomsOf: ReadonlyMap<bigint, ReturnRooms>,
    unprinted: ReadonlySet<bigint>, issues: ReadonlyMap<bigint, WorkOrderIssue> | undefined, scope?: 'fieldReturn',
  ): MaterialReturnWorkOrderLot[] {
    const rooms = roomsOf.get(workOrderId);
    if (rooms === undefined) return [];
    return lots.flatMap((lot) => {
      const { lot_no, item, uom } = factOf(facts, lot.lot_id);
      const lotCap = Prisma.Decimal.min(lot.returnable, rooms.discardedLots.get(lot.lot_id) ?? lot.returnable);
      const { returnable, suggested } = lotReturnRoom(lotCap, rooms.items.get(item.item_id) ?? null, uom.decimal_scale);
      if (returnable.lessThanOrEqualTo(0)) return [];
      // 넘긴 LOT 은 같은 출고 라인을 여러 W/O 가 나눠 가지므로 미입고량은 W/O 별로 센다.
      const issue = issues?.get(lot.goods_issue_line_id);
      const fieldReturnPendingQty = issue ? fieldReturnPending(issue, workOrderId).toNumber() : 0;
      if (scope === 'fieldReturn' && fieldReturnPendingQty <= 0) return [];
      return [{
        lotId: Number(lot.lot_id), lotNo: lot_no,
        item: { itemId: Number(item.item_id), itemCode: item.item_code, itemName: item.item_name, itemSpec: item.erp_spec },
        uom: { uomId: Number(uom.uom_id), uomCode: uom.uom_code, decimalScale: uom.decimal_scale },
        goodsIssueLineId: Number(lot.goods_issue_line_id), issuedAt: lot.issued_at.toISOString(),
        issueQty: Number(lot.issue_qty), returnableQty: returnable.toNumber(), suggestedQty: suggested.toNumber(),
        fieldReturnPendingQty,
        labelUnprinted: unprinted.has(lot.lot_id),
      }];
    });
  }

  /**
   * 받는 위치 스캔(PDA) — 위치 코드(전역 유일 · #292)로 찾는다. `plantId` 가 있으면(단말) 그 공장 창고 위치만 찾는다.
   * 없음·사용 중지(위치나 창고)·남의 공장은 404, 생산창고 위치가 아니면 400 NOT_PRODUCTION_WAREHOUSE(생산창고 판정은
   * 출고·보충과 같은 `warehouse_type_code = PRODUCTION`), 적치 대기 자리는 400 STAGING(PDA 적치 위치 판정 `verdictOf` 와 같다 —
   * 「창고 전체」는 받는다). LOT 에 매인 판정(불량창고·지정 품목·미지정 확인)은 등록(POST)이 줄마다 한다.
   */
  async locationLookup(locationCode: string, plantId: bigint | null): Promise<MaterialReturnLocationLookup> {
    const row = await this.prisma.location.findFirst({
      where: { location_code: locationCode },
      select: {
        location_id: true, location_code: true, location_name: true, is_active: true, system_role_code: true,
        warehouse: { select: { warehouse_id: true, warehouse_code: true, warehouse_name: true, warehouse_type_code: true, is_active: true, plant_id: true } },
      },
    });
    if (row === null || !row.is_active || !row.warehouse.is_active || (plantId !== null && row.warehouse.plant_id !== plantId)) {
      throw new NotFoundException(RETURN_MESSAGES.LOCATION_NOT_FOUND);
    }
    if (row.warehouse.warehouse_type_code !== PRODUCTION_WAREHOUSE) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('locationCode', 'NOT_PRODUCTION_WAREHOUSE', RETURN_MESSAGES.NOT_PRODUCTION_WAREHOUSE)]);
    }
    if (row.system_role_code === PUTAWAY_STAGING) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('locationCode', 'STAGING', VERDICT_MESSAGES.STAGING)]);
    }
    return {
      locationId: Number(row.location_id), locationCode: row.location_code, locationName: row.location_name,
      warehouse: { warehouseId: Number(row.warehouse.warehouse_id), warehouseCode: row.warehouse.warehouse_code, warehouseName: row.warehouse.warehouse_name },
    };
  }

  async lotLookup(lotNo: string, plantId: bigint | null): Promise<MaterialReturnLotLookup> {
    const lot = await this.prisma.lot.findFirst({
      where: { lot_no: lotNo, ...(plantId === null ? {} : { plant_id: plantId }) }, select: { lot_id: true },
    });
    if (lot === null) throw new NotFoundException('LOT 을 찾을 수 없습니다.');
    const facts = (await loadReturnLots(this.prisma, this.finalClose, [lot.lot_id], plantId)).get(lot.lot_id);
    if (facts === undefined || facts === 'NOT_FOUND') throw new NotFoundException('LOT 을 찾을 수 없습니다.');
    if (typeof facts === 'string') throw new ContractException(HttpStatus.BAD_REQUEST, [field('lotNo', facts, RETURN_MESSAGES[facts])]);
    const [warehouse, unprinted] = await Promise.all([
      this.prisma.warehouse.findUniqueOrThrow({
        where: { warehouse_id: facts.issue.sourceWarehouseId }, select: { warehouse_code: true, warehouse_name: true },
      }),
      unprintedSplitLotIds(this.prisma, [facts.lotId]),
    ]);
    return {
      lotId: Number(facts.lotId), lotNo: facts.lotNo,
      item: { itemId: Number(facts.itemId), itemCode: facts.itemCode, itemName: facts.itemName, itemSpec: facts.itemSpec },
      uom: { uomId: Number(facts.uomId), uomCode: facts.uomCode, decimalScale: facts.decimalScale },
      returnableQty: facts.returnable.toNumber(), suggestedQty: facts.suggested.toNumber(),
      fieldReturnPendingQty: fieldReturnPending(facts.issue).toNumber(),
      workOrder: { workOrderId: Number(facts.holder.workOrderId), workOrderNo: facts.holder.workOrderNo, finalized: facts.finalized },
      issueWarehouse: { warehouseId: Number(facts.issue.sourceWarehouseId), warehouseCode: warehouse.warehouse_code, warehouseName: warehouse.warehouse_name },
      labelUnprinted: unprinted.has(facts.lotId),
    };
  }

  async list(query: MaterialReturnListQuery): Promise<PagedResponse<MaterialReturnView>> {
    const page = pageRequest(query);
    // 반개구간 — From 이상 · To 미만(공유계약 L-3).
    const requestedAt = {
      ...(query.requestedFrom === undefined ? {} : { gte: new Date(query.requestedFrom) }),
      ...(query.requestedTo === undefined ? {} : { lt: new Date(query.requestedTo) }),
    };
    const where: Prisma.material_returnWhereInput = {
      ...filter('work_order_id', numeric('workOrderId', query.workOrderId)),
      // 문자 그대로 건다 — `x-no-code-key` 라 대조할 값 목록이 아예 없다(I-10 §5-3).
      ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
      ...(Object.keys(requestedAt).length === 0 ? {} : { requested_at: requestedAt }),
    };

    const [rows, total] = await Promise.all([
      // ⭐ 목록에도 라인을 싣는다 — 목록·상세가 같은 `MaterialReturn` 스키마라 비우면 자리마다
      //    모양이 갈린다(I-10 §5-3).
      this.prisma.material_return.findMany({
        where,
        orderBy: MATERIAL_RETURN_ORDER_BY,
        skip: page.skip,
        take: page.take,
        include: MATERIAL_RETURN_LINE_INCLUDE,
      }),
      this.prisma.material_return.count({ where }),
    ]);
    return pagedResponse(rows.map((row) => materialReturnView(row)), total, page);
  }

  /** 없으면 404(계약 선언). 라인은 `line_no` 오름차순 — 칸이 물리에 실재한다(§5-4). */
  async detail(materialReturnId: number): Promise<MaterialReturnView> {
    const row = await this.prisma.material_return.findUnique({
      where: { material_return_id: BigInt(materialReturnId) },
      include: MATERIAL_RETURN_LINE_INCLUDE,
    });
    if (row === null) throw new NotFoundException('없는 자재 반출입니다.');
    return materialReturnView(row);
  }
}

function factOf(facts: ReadonlyMap<bigint, LotFact>, lotId: bigint): LotFact {
  const found = facts.get(lotId);
  if (found === undefined) throw new Error(`LOT ${lotId} 를 다시 읽지 못했다`);
  return found;
}

/** 숫자 축에 글자가 섞이면 400 이다 — 넘기면 Prisma 검증 오류가 500 으로 샌다(`shopfloor-receipt-query.service.ts:70` 사본). */
function numeric(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  throw one(field(name, ERROR_CODE.INVALID, '숫자여야 합니다.'));
}
