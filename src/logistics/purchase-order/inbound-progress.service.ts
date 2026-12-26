import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { LOT_SPLIT_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { receivableQtyOf } from '../goods-receipt/lot-receivable';
import { MaterialPackageView, packageView } from '../material-lot-batch/material-lot-view';
import { openInboundOrderChunks } from './inbound-open-orders';
import { BlockedReason, InboundNextActionCode, InboundStageCode, labelStage, lotStage } from './inbound-stage';

type InspectionView = {
  inspectionRequestId: number;
  inspectionRequestNo: string;
  statusCode: string;
  requestedAt: string;
  judgmentCode: string | null;
  judgedAt: string | null;
};
type GoodsReceiptView = { goodsReceiptId: number; goodsReceiptNo: string; receiptDatetime: string; statusCode: string };
type PutawayView = {
  putawayTaskId: number;
  putawayTaskNo: string;
  statusCode: string;
  locationCode: string | null;
  locationName: string | null;
  /** 적치한 위치의 별칭 — 없으면 null(omf-all-around#268, 관리웹 「코드 · 별칭」 표기). */
  locationAliasName: string | null;
  completedAt: string | null;
};
type PlaceView = { locationCode: string; locationName: string; locationAliasName: string | null };

/** 계약 `InboundLotProgress` 와 동형(장부 P-110). */
export interface InboundLotProgress {
  purchaseOrderLineId: number;
  inboundReceiptId: number;
  inboundReceiptNo: string;
  inboundReceiptLineId: number;
  receiptDatetime: string;
  /** LOT·상태·입고 가능 수량은 라벨 대기 줄(`LABEL_PENDING`)에서 비어 있다. */
  lotId: number | null;
  lotNo: string | null;
  /** LOT 의 입하 LOT(피처 005 §12) — 라벨 대기 줄은 null. */
  inboundLotId: number | null;
  inboundLotNo: string | null;
  package: MaterialPackageView | null;
  receivedQty: number;
  /** 이 입하 줄에서 이 발주(의 라인들)에 배정된 합 — `receivedQty` 는 줄·LOT 전체라 발주 둘에 걸치면 그 발주 몫이 아니다. 선별 자식 LOT 은 조상 줄의 몫. */
  allocatedQty: number;
  receivableQty: number | null;
  uomCode: string;
  lotStatusCode: string | null;
  stageCode: InboundStageCode;
  nextActionCode: InboundNextActionCode;
  blockedReasons: BlockedReason[];
  inspection: InspectionView | null;
  goodsReceipt: GoodsReceiptView | null;
  putaway: PutawayView | null;
  /** 살아 있는 입고 라인의 적치 방식(피처 009 — PDA 지시 없는 적치만). 지시로 입고했거나 입고 전이면 null. */
  putawayModeCode: string | null;
  /** 적치한 자리 — 지시 없이 적치했으면 입고 라인의 도착 위치, 지시로 적치했으면 그 지시의 실제 위치. 아직이면 null. */
  putawayLocation: PlaceView | null;
}

/** 발주 id 를 함께 든 한 줄 — 목록의 묶음 수가 발주별로 센다. */
export interface InboundLotRow {
  purchaseOrderId: bigint;
  progress: InboundLotProgress;
}

/** 취소했거나 취소 요청 중인 입하 — 취소가 받은 수량을 되돌린다(`inbound-allocation.service.ts` 와 같은 기준). */
const RECEIPT_CANCEL_STATUSES = ['CANCELLED', 'CANCEL_REQUESTED'];
const POSTED = 'POSTED';
const INBOUND_LINE_SOURCE = 'INBOUND_RECEIPT_LINE';
/** 선별의 선별 정도면 충분하다 — `lot-receivable.ts` 의 상한과 같다. 순환이 생겨도 멈춘다. */
const MAX_DEPTH = 10;
/** 적치 줄이 보여 줄 작업 — 가장 뒤처진 것부터. */
const PUTAWAY_ORDER = ['PENDING', 'COMPLETED_TEMPORARY', 'COMPLETED'];

const LINE_SELECT = {
  inbound_receipt_line_id: true,
  inspection_required: true,
  // 줄이 어느 발주의 것인지는 배정이 안다 — 한 줄(LOT 하나)이 발주 둘에 걸칠 수 있다.
  inbound_receipt_po_allocation: {
    select: { purchase_order_line_id: true, allocated_qty: true, purchase_order_line: { select: { purchase_order_id: true } } },
    orderBy: { inbound_receipt_po_allocation_id: 'asc' },
  },
  inbound_receipt: {
    select: { inbound_receipt_id: true, inbound_receipt_no: true, receipt_datetime: true, status_code: true },
  },
} satisfies Prisma.inbound_receipt_lineSelect;

type InboundLine = Prisma.inbound_receipt_lineGetPayload<{ select: typeof LINE_SELECT }>;
type LabelLine = InboundLine & { received_qty: Prisma.Decimal; uom: { uom_code: string } };
/** LOT 이 따르는 입하 라인 — 선별 자식은 조상의 것. */
type LotOrigin = { line: InboundLine; rootLotId: bigint };
type ReceiptsOfLot = { goodsReceipt: GoodsReceiptView | null; putawayTasks: PutawayView[]; modes: string[]; directPlace: PlaceView | null };
const NO_RECEIPT: ReceiptsOfLot = { goodsReceipt: null, putawayTasks: [], modes: [], directPlace: null };

/**
 * 입고 관리 허브(W-01-09)의 LOT 줄. 발주 라인 → 입하 라인 → LOT(선별 자식 포함) → IQC 의뢰 → 입고 → 적치를
 * 한 번에 모아 LOT 마다 단계를 정한다. LOT 을 아직 발행하지 않은 입하 라인은 라인마다 라벨 대기 줄 하나다.
 */
@Injectable()
export class InboundProgressService {
  constructor(private readonly prisma: PrismaService) {}

  async ofPurchaseOrder(purchaseOrderId: number): Promise<InboundLotProgress[]> {
    const order = await this.prisma.purchase_order.findUnique({
      where: { purchase_order_id: purchaseOrderId },
      select: { purchase_order_id: true },
    });
    if (!order) throw new NotFoundException('없는 P/O 입니다.');
    return (await this.lotsOf([order.purchase_order_id])).map((row) => row.progress);
  }

  /** 단계 묶음 수를 셀 줄 — 할 일이 남은 발주의 `lotsOf`. 남은 일이 없는 발주는 줄이 빠진다(묶음 수가 모두 0 이다). */
  async openLotsOf(purchaseOrderIds: readonly bigint[]): Promise<InboundLotRow[]> {
    const rows: InboundLotRow[] = [];
    for (const chunk of await openInboundOrderChunks(this.prisma, purchaseOrderIds)) {
      for (const row of await this.lotsOf(chunk)) rows.push(row);
    }
    return rows;
  }

  async lotsOf(purchaseOrderIds: readonly bigint[]): Promise<InboundLotRow[]> {
    if (purchaseOrderIds.length === 0) return [];
    const wanted = new Set(purchaseOrderIds);
    const lines = await this.prisma.inbound_receipt_line.findMany({
      where: { inbound_receipt_po_allocation: { some: { purchase_order_line: { purchase_order_id: { in: [...wanted] } } } } },
      select: { ...LINE_SELECT, lot_id: true, received_qty: true, uom: { select: { uom_code: true } } },
      orderBy: { inbound_receipt_line_id: 'asc' },
    });
    const lotsByLine = await this.lotsOfLines(lines);
    const labelRows = lines.flatMap((line) => (lotsByLine.has(line.inbound_receipt_line_id) ? [] : labelRow(line, wanted)));
    const origins = await this.withSplitChildren(lines, lotsByLine);
    const lotIds = [...origins.keys()];
    const [lots, receivable, inspections, holds, receipts] = await Promise.all([
      this.prisma.lot.findMany({
        where: { lot_id: { in: lotIds } },
        select: {
          lot_id: true, lot_no: true, initial_qty: true, status_code: true, uom: { select: { uom_code: true } },
          inbound_lot_id: true, inbound_lot: { select: { inbound_lot_no: true } },
          package_uom_id: true, package_count: true, qty_per_package: true, package_uom: { select: { uom_code: true, uom_name: true } },
        },
        orderBy: { lot_id: 'asc' },
      }),
      receivableQtyOf(this.prisma, lotIds),
      this.inspections(lotIds),
      this.openHolds(lotIds),
      this.receipts(lotIds),
    ]);
    const lotRows = lots.flatMap((lot): InboundLotRow[] => {
      const origin = origins.get(lot.lot_id);
      if (origin === undefined) return [];
      const { line, rootLotId } = origin;
      const orders = ordersOf(line, wanted);
      if (orders.size === 0) return [];
      const header = line.inbound_receipt;
      const inspection = inspections.get(lot.lot_id) ?? inspections.get(rootLotId) ?? null;
      const receivableQty = receivable.get(lot.lot_id) ?? new Prisma.Decimal(0);
      const { goodsReceipt, putawayTasks, modes, directPlace } = receipts.get(lot.lot_id) ?? NO_RECEIPT;
      const stage = lotStage({
        receiptCancelled: RECEIPT_CANCEL_STATUSES.includes(header.status_code),
        lotStatusCode: lot.status_code,
        inspectionRequired: line.inspection_required,
        inspectionStatusCode: inspection?.statusCode ?? null,
        openHolds: holds.get(lot.lot_id) ?? [],
        receivableQty,
        putawayStatusCodes: putawayTasks.map((task) => task.statusCode),
        putawayModeCodes: modes,
      });
      const task = putawayTasks[0] ?? null;
      const progress: OrderlessProgress = {
        ...lineFields(line),
        lotId: Number(lot.lot_id),
        lotNo: lot.lot_no,
        inboundLotId: lot.inbound_lot_id === null ? null : Number(lot.inbound_lot_id),
        inboundLotNo: lot.inbound_lot?.inbound_lot_no ?? null,
        package: packageView(lot),
        receivedQty: lot.initial_qty.toNumber(),
        receivableQty: receivableQty.toNumber(),
        uomCode: lot.uom.uom_code,
        lotStatusCode: lot.status_code,
        ...stage,
        inspection,
        goodsReceipt,
        putaway: task,
        putawayModeCode: modes[0] ?? null,
        putawayLocation: directPlace ?? (task?.locationCode == null ? null : {
          locationCode: task.locationCode, locationName: task.locationName ?? '', locationAliasName: task.locationAliasName,
        }),
      };
      return perOrder(orders, progress);
    });
    return [...labelRows, ...lotRows];
  }

  /**
   * 줄마다 그 LOT 들 — 옛 줄은 `lot_id` 하나, 새 흐름 줄(`lot_id` 없음)은 원천이 그 줄인 자재 관리 LOT 전부(피처 005).
   * LOT 이 없는 줄은 맵에 없다(라벨 대기).
   */
  private async lotsOfLines(lines: { inbound_receipt_line_id: bigint; lot_id: bigint | null }[]): Promise<Map<bigint, bigint[]>> {
    const byLine = new Map<bigint, bigint[]>();
    for (const line of lines) if (line.lot_id !== null) byLine.set(line.inbound_receipt_line_id, [line.lot_id]);
    const bare = lines.filter((line) => line.lot_id === null).map((line) => line.inbound_receipt_line_id);
    if (bare.length === 0) return byLine;
    const sourced = await this.prisma.lot.findMany({
      where: { source_type_code: INBOUND_LINE_SOURCE, source_id: { in: bare } },
      select: { lot_id: true, source_id: true },
      orderBy: { lot_id: 'asc' },
    });
    for (const lot of sourced) byLine.set(lot.source_id, [...(byLine.get(lot.source_id) ?? []), lot.lot_id]);
    return byLine;
  }

  /** 입하 LOT 마다 그 입하 라인. 선별 자식(`LOT_SPLIT`)은 조상의 라인을 따른다 — 검사 대상 표식도 그렇다. */
  private async withSplitChildren(
    lines: (InboundLine & { lot_id: bigint | null })[],
    lotsByLine: Map<bigint, bigint[]>,
  ): Promise<Map<bigint, LotOrigin>> {
    const origins = new Map<bigint, LotOrigin>();
    for (const { lot_id: _lotId, ...line } of lines) {
      for (const lotId of lotsByLine.get(line.inbound_receipt_line_id) ?? []) origins.set(lotId, { line, rootLotId: lotId });
    }
    let frontier = [...origins.keys()];
    for (let depth = 0; frontier.length > 0 && depth < MAX_DEPTH; depth += 1) {
      const children = await this.prisma.lot.findMany({
        where: { parent_lot_id: { in: frontier }, source_type_code: LOT_SPLIT_SOURCE },
        select: { lot_id: true, parent_lot_id: true },
      });
      frontier = [];
      for (const child of children) {
        const parent = child.parent_lot_id === null ? undefined : origins.get(child.parent_lot_id);
        if (parent === undefined || origins.has(child.lot_id)) continue;
        origins.set(child.lot_id, parent);
        frontier.push(child.lot_id);
      }
    }
    return origins;
  }

  /**
   * LOT 마다 가장 최근 IQC 의뢰. 판정은 의뢰가 끝났을 때만 — 재검사 중에는 앞 판정을 싣지 않는다.
   * 입하 LOT 요청(`lot_id` 없음 · 피처 005)은 그 입하 LOT 의 자재 관리 LOT 전부에 걸리고 판정은 요청의 종합 판정이다.
   */
  private async inspections(lotIds: bigint[]): Promise<Map<bigint, InspectionView>> {
    const requests = await this.prisma.inspection_request.findMany({
      where: {
        // 입하 LOT 요청은 마감 취소로 CANCELLED 가 된 옛 요청을 뺀다(다시 마감하면 새 요청이 «현재»다).
        OR: [
          { lot_id: { in: lotIds } },
          { lot_id: null, status_code: { not: 'CANCELLED' }, inbound_lot: { lot: { some: { lot_id: { in: lotIds } } } } },
        ],
        inspection_type_code: 'IQC',
      },
      orderBy: [{ requested_at: 'desc' }, { inspection_request_id: 'desc' }],
      select: {
        inspection_request_id: true,
        inspection_request_no: true,
        status_code: true,
        requested_at: true,
        lot_id: true,
        overall_judgment_code: true,
        confirmed_at: true,
        inbound_lot: { select: { lot: { where: { lot_id: { in: lotIds } }, select: { lot_id: true } } } },
        inspection_result: {
          where: { status_code: 'CONFIRMED' },
          orderBy: { inspection_round: 'desc' },
          take: 1,
          select: { overall_judgment_code: true, confirmed_at: true },
        },
      },
    });
    const byLot = new Map<bigint, InspectionView>();
    for (const request of requests) {
      const byRequest = request.lot_id === null;
      const targets = byRequest ? (request.inbound_lot?.lot ?? []).map((lot) => lot.lot_id) : [request.lot_id as bigint];
      const completed = request.status_code === 'COMPLETED';
      const judged = completed && !byRequest ? request.inspection_result[0] : undefined;
      const view: InspectionView = {
        inspectionRequestId: Number(request.inspection_request_id),
        inspectionRequestNo: request.inspection_request_no,
        statusCode: request.status_code,
        requestedAt: request.requested_at.toISOString(),
        judgmentCode: (byRequest ? (completed ? request.overall_judgment_code : null) : judged?.overall_judgment_code) ?? null,
        judgedAt: (byRequest ? (completed ? request.confirmed_at : null) : judged?.confirmed_at)?.toISOString() ?? null,
      };
      for (const lotId of targets) if (!byLot.has(lotId)) byLot.set(lotId, view);
    }
    return byLot;
  }

  /** 열린 보류(`released_at IS NULL`)의 사유와 이름 — 건 순서대로, 같은 사유는 한 번. */
  private async openHolds(lotIds: bigint[]): Promise<Map<bigint, BlockedReason[]>> {
    const holds = await this.prisma.lot_hold.findMany({
      where: { lot_id: { in: lotIds }, released_at: null },
      orderBy: [{ held_at: 'asc' }, { lot_hold_id: 'asc' }],
      select: { lot_id: true, reason_code: true },
    });
    const codes = [...new Set(holds.map((hold) => hold.reason_code))];
    const names =
      codes.length === 0
        ? []
        : await this.prisma.code_value.findMany({
          where: { code: { in: codes }, code_group: { group_code: 'LOT_HOLD_REASON' } },
          select: { code: true, code_name: true },
        });
    const nameOf = new Map(names.map((value) => [value.code, value.code_name]));
    const byLot = new Map<bigint, BlockedReason[]>();
    for (const hold of holds) {
      const reasons = byLot.get(hold.lot_id) ?? [];
      if (!reasons.some((reason) => reason.code === hold.reason_code)) {
        reasons.push({ code: hold.reason_code, name: nameOf.get(hold.reason_code) ?? hold.reason_code });
      }
      byLot.set(hold.lot_id, reasons);
    }
    return byLot;
  }

  /**
   * LOT 마다 가장 최근 입고(취소 완료는 뺀다)와 적치 작업. 적치는 «살아 있는»(POSTED) 입고의 것만 —
   * 입고를 취소해도 그 작업은 PENDING 으로 남지만 끝낼 수 없다(`putaway-complete.service.ts`).
   */
  private async receipts(lotIds: bigint[]): Promise<Map<bigint, ReceiptsOfLot>> {
    const lines = await this.prisma.goods_receipt_line.findMany({
      where: { lot_id: { in: lotIds }, goods_receipt: { status_code: { not: 'CANCELLED' } } },
      orderBy: [{ goods_receipt: { receipt_datetime: 'desc' } }, { goods_receipt_line_id: 'desc' }],
      select: {
        lot_id: true,
        putaway_mode_code: true,
        location: { select: { location_code: true, location_name: true, alias_name: true } },
        goods_receipt: {
          select: { goods_receipt_id: true, goods_receipt_no: true, receipt_datetime: true, status_code: true },
        },
        putaway_task: {
          where: { status_code: { not: 'CANCELLED' } },
          select: {
            putaway_task_id: true,
            putaway_task_no: true,
            status_code: true,
            completed_at: true,
            location_putaway_task_actual_location_idTolocation: { select: { location_code: true, location_name: true, alias_name: true } },
          },
        },
      },
    });
    const byLot = new Map<bigint, ReceiptsOfLot>();
    for (const { lot_id: lotId, goods_receipt: header, putaway_task: tasks, putaway_mode_code: mode, location: destination } of lines) {
      const entry = byLot.get(lotId) ?? {
        goodsReceipt: {
          goodsReceiptId: Number(header.goods_receipt_id),
          goodsReceiptNo: header.goods_receipt_no,
          receiptDatetime: header.receipt_datetime.toISOString(),
          statusCode: header.status_code,
        },
        putawayTasks: [],
        modes: [],
        directPlace: null,
      };
      // 지시 없이 적치한 입고(피처 009)는 지시가 없다 — 라인의 적치 방식과 도착 위치가 적치 결과다.
      if (header.status_code === POSTED && mode != null) {
        entry.modes.push(mode);
        entry.directPlace ??= { locationCode: destination.location_code, locationName: destination.location_name, locationAliasName: destination.alias_name };
      }
      if (header.status_code === POSTED) {
        for (const task of tasks) {
          const location = task.location_putaway_task_actual_location_idTolocation;
          entry.putawayTasks.push({
            putawayTaskId: Number(task.putaway_task_id),
            putawayTaskNo: task.putaway_task_no,
            statusCode: task.status_code,
            locationCode: location?.location_code ?? null,
            locationName: location?.location_name ?? null,
            locationAliasName: location?.alias_name ?? null,
            completedAt: task.completed_at?.toISOString() ?? null,
          });
        }
      }
      byLot.set(lotId, entry);
    }
    for (const entry of byLot.values()) entry.putawayTasks.sort(byPutawayOrder);
    return byLot;
  }
}

/** 가장 뒤처진 작업이 앞 — 같은 상태면 늦게 끝난 것이 앞. */
function byPutawayOrder(a: PutawayView, b: PutawayView): number {
  const rank = PUTAWAY_ORDER.indexOf(a.statusCode) - PUTAWAY_ORDER.indexOf(b.statusCode);
  if (rank !== 0) return rank;
  return (b.completedAt ?? '').localeCompare(a.completedAt ?? '');
}

/**
 * 물은 발주마다 그 발주의 라인 — 한 줄(LOT 하나)이 발주 둘에 배정되면 두 발주 아래에 다 보인다.
 * 같은 발주의 라인 둘에 배정됐으면 먼저 배정한 라인으로 묶는다.
 */
type OrderlessProgress = Omit<InboundLotProgress, 'purchaseOrderLineId' | 'allocatedQty'>;
/** 발주마다 줄이 가리킬 첫 라인과 그 발주 라인들에 배정된 합. */
type OrderShare = { purchaseOrderLineId: bigint; allocatedQty: Prisma.Decimal };

function ordersOf(line: InboundLine, wanted: ReadonlySet<bigint>): Map<bigint, OrderShare> {
  const orders = new Map<bigint, OrderShare>();
  for (const allocation of line.inbound_receipt_po_allocation) {
    const orderId = allocation.purchase_order_line.purchase_order_id;
    if (!wanted.has(orderId)) continue;
    const share = orders.get(orderId);
    if (share === undefined) orders.set(orderId, { purchaseOrderLineId: allocation.purchase_order_line_id, allocatedQty: allocation.allocated_qty });
    else share.allocatedQty = share.allocatedQty.plus(allocation.allocated_qty);
  }
  return orders;
}

function perOrder(orders: Map<bigint, OrderShare>, progress: OrderlessProgress): InboundLotRow[] {
  return [...orders].map(([purchaseOrderId, share]) => ({
    purchaseOrderId,
    progress: { purchaseOrderLineId: Number(share.purchaseOrderLineId), allocatedQty: share.allocatedQty.toNumber(), ...progress },
  }));
}

function lineFields(line: InboundLine): Pick<InboundLotProgress,
  'inboundReceiptId' | 'inboundReceiptNo' | 'inboundReceiptLineId' | 'receiptDatetime'> {
  const header = line.inbound_receipt;
  return {
    inboundReceiptId: Number(header.inbound_receipt_id),
    inboundReceiptNo: header.inbound_receipt_no,
    inboundReceiptLineId: Number(line.inbound_receipt_line_id),
    receiptDatetime: header.receipt_datetime.toISOString(),
  };
}

/** LOT 이 없는 입하 라인 — 수량·단위는 라인의 것이고 LOT·검사·입고·적치 칸은 비어 있다. */
function labelRow(line: LabelLine, wanted: ReadonlySet<bigint>): InboundLotRow[] {
  const orders = ordersOf(line, wanted);
  if (orders.size === 0) return [];
  const progress: OrderlessProgress = {
    ...lineFields(line),
    lotId: null,
    lotNo: null,
    inboundLotId: null,
    inboundLotNo: null,
    package: null,
    receivedQty: line.received_qty.toNumber(),
    receivableQty: null,
    uomCode: line.uom.uom_code,
    lotStatusCode: null,
    ...labelStage(RECEIPT_CANCEL_STATUSES.includes(line.inbound_receipt.status_code)),
    inspection: null,
    goodsReceipt: null,
    putaway: null,
    putawayModeCode: null,
    putawayLocation: null,
  };
  return perOrder(orders, progress);
}
