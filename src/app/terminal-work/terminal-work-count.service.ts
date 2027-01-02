import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { TerminalContext } from '../../auth/terminal-context';
import { shopfloorReceiptWhere } from '../../logistics/goods-issue/goods-issue-query.service';
import { pickingOrderWhere, shopfloorReceiptOrderCount } from '../../logistics/picking/picking-query.service';
import { ordersWithoutStock } from '../../logistics/picking/whole-lot/stock-availability';
import { putawayTaskWhere } from '../../logistics/putaway/putaway-task.service';
import { pendingLotCountOfPlant } from '../../logistics/putaway-direct/pending-lot-query';
import { FROM_SQL as REQUEST_FROM_SQL } from '../../logistics/shipment-request/shipment-request-query.sql';
import { shipmentRequestWhereSql } from '../../logistics/shipment-request/shipment-request-query.service';
import { requestHasOpenLineInScopeSql } from '../../logistics/shipment-request/shipment-request-terminal-view';
import { stockTransferWhere } from '../../logistics/stock-transfer/stock-transfer-query.service';
import { TerminalListScope } from '../../logistics/terminal-list-scope';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { MaterialReturnQueryService } from '../../production/material-return/material-return-query.service';
import { workOrderListWhere } from '../../production/work-order/work-order-query.service';
import { inspectionRequestListWhere } from '../../quality/inspection/inspection-request.service';

export interface MobileWorkCounts {
  putaway: number;
  materialPicking: number;
  /** PDA 생산창고 출고(M-01-16 · 피처 021) — 통째 지시서 REGISTERED. */
  productionIssue: number;
  stockTransferArrival: number;
  /** PDA 생산창고 입고(M-01-09) — 단말 창고로 와서 아직 받지 않은 출고. */
  shopfloorReceipt: number;
  /** 같은 화면의 덜 받은 출고 — 나머지를 더 받을 수 있는 것. */
  shopfloorReceiptPartial: number;
  /** 받을 출고가 남은 피킹 지시서 — 같은 화면을 요청마다 한 줄로 보일 때의 건수. */
  shopfloorReceiptOrder: number;
  materialReturn: number;
  shipmentPicking: number;
}

export interface PopWorkCounts {
  workStart: number;
  emergencyWorkOrder: number;
  reworkResult: number;
  oqcInspection: number;
  shipmentCompletion: number;
}

/**
 * 단말 작업 수(omf-all-around#190 · research R-5). ⭐ 배지 수 = 그 화면 목록 건수 — 각 목록이 쓰는 조건 함수를
 * 그대로 불러 센다. 화면이 부르는 질의(아래 각 줄)를 바꾸면 여기도 바꾼다. 알림 설정과 무관하다(FR-019).
 * 「오늘」은 공장 시간대 날짜다(화면은 기기 날짜 — 현장은 같은 시간대다).
 */
/** P-04-07 찾기가 보는 출하일 범위(오늘부터 거꾸로) — 클라 `pop-shipment-complete/model.ts` `SEARCH_LOOKBACK_DAYS`. */
export const SHIPMENT_COMPLETION_LOOKBACK_DAYS = 30;

/** `YYYY-MM-DD` 에서 n 일 전(달력 날짜 — 시간대 무관). */
export function daysBefore(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00.000Z`);
  at.setUTCDate(at.getUTCDate() - days);
  return at.toISOString().slice(0, 10);
}

@Injectable()
export class TerminalWorkCountService {
  constructor(private readonly prisma: PrismaService, private readonly returns: MaterialReturnQueryService) {}

  async counts(terminal: TerminalContext): Promise<MobileWorkCounts | PopWorkCounts> {
    const scope: TerminalListScope = { plantId: terminal.plantId, warehouseId: terminal.warehouseId ?? null };
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: terminal.plantId }, select: { timezone_code: true } });
    const today = localDate(new Date(), plant.timezone_code);
    return terminal.terminalTypeCode === 'POP' ? this.pop(terminal, scope, today) : this.mobile(scope, today);
  }

  private async mobile(scope: TerminalListScope, today: string): Promise<MobileWorkCounts> {
    const request = shipmentRequestWhereSql({ shipDateFrom: today, shipDateTo: today }, { ...scope, rule: 'LINE' });
    // 이 기기 범위 안 줄의 피킹이 남은 지시서만(피처 012 FR-010) — 다른 공장 창고 줄만 남았으면 세지 않는다.
    const open = requestHasOpenLineInScopeSql('sr', scope, (value) => `$${request.params.push(value)}`);
    const [putawayTasks, pendingLots, materialPicking, productionIssue, stockTransferArrival, shopfloorReceipt, shopfloorReceiptPartial, shopfloorReceiptOrder, materialReturn, shipmentPicking] = await Promise.all([
      // M-01-05 적치: statusCode=PENDING
      this.prisma.putaway_task.count({ where: putawayTaskWhere({ statusCode: 'PENDING' }, scope) }),
      // M-01-05 적치 대기 LOT(피처 009): GET /logistics/putaway-pending-lots — 창고가 있으면 그 창고에 둘 LOT 만(2026-12-11)
      pendingLotCountOfPlant(this.prisma, scope.plantId, scope.warehouseId),
      // M-01-08 자재 출고·피킹: statusCode=REGISTERED·wholeLot=false, 화면이 출처를 자재 출고 요청으로 거른다.
      // 재고 없이 낸 품목 단위 지시서는 집을 재고가 있을 때만 센다(사용자 결정 2026-12-26).
      this.stockedOrderCount({ AND: [pickingOrderWhere({ statusCode: 'REGISTERED', wholeLot: 'false' }, scope), { source_document_type_code: 'MATERIAL_ISSUE_REQUEST' }] }),
      // M-01-16 생산창고 출고(피처 021): statusCode=REGISTERED·wholeLot=true 가운데 집을 재고가 있는 것만(stockAvailable · 사용자 결정 2026-12-14)
      this.stockedOrderCount(pickingOrderWhere({ statusCode: 'REGISTERED', wholeLot: 'true' }, scope)),
      // M-01-10 재고 이동: inTransitOnly=true(도착 창고 기준)
      stockTransferWhere(this.prisma, { inTransitOnly: true }, scope).then((where) => this.prisma.stock_transfer.count({ where })),
      // M-01-09 생산창고 입고: awaitingShopfloorReceiptOnly=true · destinationWarehouseId=단말 창고
      shopfloorReceiptWhere(this.prisma, scope, 'WAITING').then((where) => this.prisma.goods_issue.count({ where })),
      // 같은 화면: partiallyReceivedOnly=true · destinationWarehouseId=단말 창고
      shopfloorReceiptWhere(this.prisma, scope, 'PARTIAL').then((where) => this.prisma.goods_issue.count({ where })),
      // 같은 화면(요청 단위): GET /logistics/picking-orders?shopfloorReceiptWaiting=true · toWarehouseId=단말 창고
      shopfloorReceiptOrderCount(this.prisma, scope),
      this.returns.fieldReturnLotCount(scope.plantId, scope.warehouseId),
      // 제품 출하 피킹: 오늘 출하일 중 피킹이 끝나지 않은 출하지시(확정 항목 5 — 목록은 끝난 것도 보인다)
      this.rawCount(`SELECT count(*)::int AS total FROM ${REQUEST_FROM_SQL} WHERE (${request.sql}) AND ${open}`, request.params),
    ]);
    return { putaway: putawayTasks + pendingLots, materialPicking, productionIssue, stockTransferArrival, shopfloorReceipt, shopfloorReceiptPartial, shopfloorReceiptOrder, materialReturn, shipmentPicking };
  }

  private async stockedOrderCount(where: Prisma.picking_orderWhereInput): Promise<number> {
    const rows = await this.prisma.picking_order.findMany({
      where,
      select: { picking_order_id: true, source_document_id: true, warehouse_id: true, status_code: true, whole_lot: true, item_level: true },
    });
    const empty = await ordersWithoutStock(this.prisma, rows);
    return rows.length - empty.size;
  }

  private async pop(terminal: TerminalContext, scope: TerminalListScope, today: string): Promise<PopWorkCounts> {
    // P-02-01 작업 시작: 설비가 있으면 그 설비 + 설비 미정 W/O(화면 기본 보기)
    const equipment = terminal.equipmentId === null ? {} : { plannedEquipmentId: Number(terminal.equipmentId), includeUnplannedEquipment: true };
    const workOrders = (query: Parameters<typeof workOrderListWhere>[1]) =>
      workOrderListWhere(this.prisma, query, terminal).then((where) => this.prisma.work_order.count({ where }));
    const [workStart, emergencyWorkOrder, reworkResult, oqcInspection, shipmentCompletion] = await Promise.all([
      workOrders({ open: true, ...equipment }),
      // P-02-12 긴급 W/O: workOrderTypeCode=EMERGENCY, open=true
      workOrders({ workOrderTypeCode: 'EMERGENCY', open: true }),
      // P-04-03 재작업 실적: workOrderTypeCode=REWORK, open=true(PLANNED 는 고를 수 없어 세지 않는다)
      workOrders({ workOrderTypeCode: 'REWORK', open: true }),
      // P-04-06 OQC: inspectionTypeCode=OQC, pendingOnly=true
      inspectionRequestListWhere(this.prisma, { inspectionTypeCode: 'OQC', pendingOnly: true }, {
        plantId: terminal.plantId,
        terminalId: terminal.terminalId,
        terminalTypeCode: 'POP',
      }).then((where) => this.prisma.inspection_request.count({ where })),
      this.shipmentCompletion(scope.plantId, today),
    ]);
    return { workStart, emergencyWorkOrder, reworkResult, oqcInspection, shipmentCompletion };
  }

  /**
   * P-04-07 출하 완료(피처 010): 완료 대기 지시서 — 찾기 「완료 대기만」과 같은 범위(출하일 오늘 −30일부터 끝 없이,
   * 클라 `SEARCH_LOOKBACK_DAYS`). 검증 1회차: 오늘 하루만 세어 다음 날 출하분이 배지에서 빠졌다.
   */
  private async shipmentCompletion(plantId: bigint, today: string): Promise<number> {
    const ready = shipmentRequestWhereSql(
      { shipDateFrom: daysBefore(today, SHIPMENT_COMPLETION_LOOKBACK_DAYS), completionReadyOnly: true },
      { plantId, warehouseId: null, rule: 'BUSINESS_UNIT' },
    );
    return this.rawCount(`SELECT count(*)::int AS total FROM ${REQUEST_FROM_SQL} WHERE ${ready.sql}`, ready.params);
  }

  private async rawCount(sql: string, params: unknown[]): Promise<number> {
    const [row] = await this.prisma.$queryRawUnsafe<{ total: number }[]>(sql, ...params);
    return row.total;
  }
}
