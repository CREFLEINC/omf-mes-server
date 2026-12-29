import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { boxView, packageView, type BoxView, type MaterialPackageView } from '../material-lot-batch/material-lot-view';
import { InboundLotAutoFinalizeStateCode, idsInAutoFinalizeStates, needsCheckIds } from './inbound-lot-auto-finalize-status';
import { lastRegistrationsOf } from './inbound-lot-event';
import { LotFinalizeFacts, finalizableIds, finalizeFactsOf } from './inbound-lot-finalizable';
import { onlyOpenReceiptBlocks, reopenStatesOf } from './inbound-lot-reopenable';
import { unallocatedQtyByInboundLot } from './inbound-lot-return';
import { InboundLotView, loadInboundLotViews } from './inbound-lot-view';

export interface InboundLotQuery {
  plantId?: number;
  /** 화면이 보이는 입하 LOT 들을 상세까지 한 번에(사용자 결정 2026-12-26). */
  inboundLotIds?: number[];
  withDetail?: boolean;
  supplierId?: number;
  itemId?: number;
  statusCode?: string[] | string;
  closable?: boolean | string;
  reopenable?: boolean | string;
  closedAutomatically?: boolean | string;
  finalizable?: boolean | string;
  hasUnallocated?: boolean | string;
  needsCheck?: boolean | string;
  autoFinalizeStateCode?: InboundLotAutoFinalizeStateCode;
  erpSendModeCode?: string;
  receivingDateFrom?: string;
  receivingDateTo?: string;
  q?: string;
  page?: number;
  size?: number;
}

/** 계약 `InboundLotMaterialLot`. */
export interface InboundLotMaterialLotView extends BoxView {
  lotId: number;
  lotNo: string;
  lotQty: number;
  package: MaterialPackageView | null;
  originalLabelQty: number | null;
  supplierLotNo: string | null;
  lifecycleStatusCode: string;
  statusCode: string;
  registeredAt: string;
  fromSupplierLabel: boolean;
  goodsReceived: boolean;
  goodsReceivedQty: number;
  dispositionStatusCode: 'IN_PROGRESS' | 'RETURNED' | 'DISPOSED' | null;
}

export interface InboundLotEventView {
  eventCode: string;
  occurredAt: string;
  actorName: string | null;
}

export interface InboundLotDetailView extends InboundLotView {
  lots: InboundLotMaterialLotView[];
  events: InboundLotEventView[];
}

const SUPPLIER_LOT = 'SUPPLIER_LOT';

/** 입하 LOT 조회(피처 005 §2) — PDA M-01-01·M-01-03 · 관리웹 W-01-16·W-01-01. */
@Injectable()
export class InboundLotQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InboundLotQuery): Promise<PagedResponse<InboundLotView | InboundLotDetailView>> {
    if (query.plantId === undefined && query.inboundLotIds === undefined) throw one(field('plantId', ERROR_CODE.REQUIRED, '공장을 고르세요.'));
    const page = pageRequest(query);
    const statuses = typeof query.statusCode === 'string' ? query.statusCode.split(',') : query.statusCode;
    const q = query.q?.trim();
    const where: Prisma.inbound_lotWhereInput = {
      ...(query.plantId === undefined ? {} : { plant_id: query.plantId }),
      ...(query.inboundLotIds === undefined ? {} : { inbound_lot_id: { in: query.inboundLotIds } }),
      ...(query.supplierId === undefined ? {} : { supplier_id: query.supplierId }),
      ...(query.itemId === undefined ? {} : { item_id: query.itemId }),
      ...(statuses === undefined ? {} : { status_code: { in: statuses } }),
      ...(query.erpSendModeCode === undefined ? {} : { erp_send_mode_code: query.erpSendModeCode }),
      ...(query.receivingDateFrom === undefined && query.receivingDateTo === undefined ? {} : {
        receiving_date: {
          ...(query.receivingDateFrom === undefined ? {} : { gte: new Date(`${query.receivingDateFrom}T00:00:00Z`) }),
          ...(query.receivingDateTo === undefined ? {} : { lte: new Date(`${query.receivingDateTo}T00:00:00Z`) }),
        },
      }),
      ...(q ? { OR: [
        { inbound_lot_no: { contains: q, mode: 'insensitive' } },
        { item: { OR: [{ item_code: { contains: q, mode: 'insensitive' } }, { item_name: { contains: q, mode: 'insensitive' } }] } },
      ] } : {}),
    };
    const closable = flag(query.closable);
    const reopenable = flag(query.reopenable);
    const closedAutomatically = flag(query.closedAutomatically);
    const finalizable = flag(query.finalizable);
    const and: Prisma.inbound_lotWhereInput[] = [];
    if (closable !== undefined) and.push(closable ? { status_code: 'RECEIVING' } : { status_code: { not: 'RECEIVING' } });
    if (closedAutomatically !== undefined) and.push({ closed_automatically: closedAutomatically });
    if (reopenable !== undefined) {
      const ids = await this.reopenableIds(query.plantId);
      and.push({ inbound_lot_id: reopenable ? { in: ids } : { notIn: ids } });
    }
    if (finalizable !== undefined) {
      const ids = await finalizableIds(this.prisma, { ...where, ...(and.length > 0 ? { AND: [...and] } : {}) });
      and.push({ inbound_lot_id: finalizable ? { in: ids } : { notIn: ids } });
    }
    const hasUnallocated = flag(query.hasUnallocated);
    if (hasUnallocated !== undefined) {
      const ids = [...(await unallocatedQtyByInboundLot(this.prisma, { ...where, AND: [...and] })).keys()];
      and.push({ inbound_lot_id: hasUnallocated ? { in: ids } : { notIn: ids } });
    }
    const needsCheck = flag(query.needsCheck);
    if (needsCheck !== undefined) {
      const ids = await needsCheckIds(this.prisma, await finalizableIds(this.prisma, { ...where, AND: [...and] }));
      and.push({ inbound_lot_id: needsCheck ? { in: ids } : { notIn: ids } });
    }
    if (query.autoFinalizeStateCode !== undefined) {
      const finalizableNow = await finalizableIds(this.prisma, { ...where, AND: [...and] });
      and.push({ inbound_lot_id: { in: await idsInAutoFinalizeStates(this.prisma, finalizableNow, [query.autoFinalizeStateCode]) } });
    }
    if (and.length > 0) where.AND = and;
    const [total, items] = await Promise.all([
      this.prisma.inbound_lot.count({ where }),
      loadInboundLotViews(this.prisma, where, {
        orderBy: [{ receiving_date: 'desc' }, { inbound_lot_no: 'desc' }], skip: page.skip, take: page.size,
      }),
    ]);
    return pagedResponse(flag(query.withDetail) ? await this.withDetails(items) : items, total, page);
  }

  /**
   * 마감 취소 목록(M-01-03) 입하 LOT — 판정이 집계(IQC 결과·입고·결재·같은 조합)라 SQL 조건으로 못 적어 후보(새 흐름 마감)를 모아 가른다.
   * 같은 조합 입하 중 하나만 막는 건도 넣는다 — 그쪽을 마감하면 풀리니 화면이 막힘 줄과 함께 보여 준다(행 reopenable 은 false).
   */
  private async reopenableIds(plantId: number | undefined): Promise<bigint[]> {
    const candidates = await this.prisma.inbound_lot.findMany({
      where: { ...(plantId === undefined ? {} : { plant_id: plantId }), status_code: 'RECEIVED', erp_send_mode_code: 'ON_FINALIZE' }, select: { inbound_lot_id: true },
    });
    const states = await reopenStatesOf(this.prisma, candidates.map((row) => row.inbound_lot_id));
    return [...states].filter(([, state]) => state.blockers.length === 0 || onlyOpenReceiptBlocks(state.blockers)).map(([id]) => id);
  }

  async get(inboundLotId: number): Promise<InboundLotDetailView> {
    const [view] = await loadInboundLotViews(this.prisma, { inbound_lot_id: BigInt(inboundLotId) });
    if (view === undefined) throw new NotFoundException('없는 입하 LOT 입니다.');
    return (await this.withDetails([view]))[0];
  }

  private async withDetails(views: InboundLotView[]): Promise<InboundLotDetailView[]> {
    const ids = views.map((view) => BigInt(view.inboundLotId));
    const [lots, registered, events, facts] = await Promise.all([
      this.prisma.lot.findMany({
        where: { inbound_lot_id: { in: ids } },
        select: {
          inbound_lot_id: true, lot_id: true, lot_no: true, initial_qty: true, lifecycle_status_code: true, status_code: true, created_at: true,
          package_uom_id: true, package_count: true, qty_per_package: true, box_count: true, qty_per_box: true, package_uom: { select: { uom_code: true, uom_name: true } },
          lot_external_identifier: {
            where: { identifier_type_code: SUPPLIER_LOT }, select: { external_identifier: true },
            orderBy: { lot_external_identifier_id: 'asc' }, take: 1,
          },
        },
        orderBy: { lot_no: 'asc' },
      }),
      lastRegistrationsOf(this.prisma, ids),
      this.prisma.inbound_lot_event.findMany({
        where: { inbound_lot_id: { in: ids } },
        select: { inbound_lot_id: true, event_type_code: true, occurred_at: true, actor_user: { select: { user_name: true } }, actor_worker: { select: { worker_name: true } } },
        orderBy: [{ occurred_at: 'asc' }, { inbound_lot_event_id: 'asc' }],
      }),
      finalizeFactsOf(this.prisma, ids),
    ]);
    return views.map((view, index) => {
      const id = ids[index];
      const lotFacts = facts.get(id)?.lots ?? new Map<string, LotFinalizeFacts>();
      return {
        ...view,
        lots: lots.filter((lot) => lot.inbound_lot_id === id).map((lot) => {
          const registration = registered.get(id)?.get(String(lot.lot_id));
          return {
            lotId: Number(lot.lot_id), lotNo: lot.lot_no, lotQty: Number(lot.initial_qty), package: packageView(lot),
            ...boxView(lot), originalLabelQty: labelQtyIfChanged(registration?.label?.qty, lot.initial_qty),
            supplierLotNo: lot.lot_external_identifier[0]?.external_identifier ?? null,
            // 이전 데이터 LOT 은 생애가 NULL(= 사용 중)이다.
            lifecycleStatusCode: lot.lifecycle_status_code ?? 'ACTIVE', statusCode: lot.status_code,
            registeredAt: (registration?.at ?? lot.created_at).toISOString(),
            fromSupplierLabel: registration?.fromSupplierLabel ?? false,
            ...lotFinalizeView(lotFacts.get(String(lot.lot_id))),
          };
        }),
        events: events.filter((event) => event.inbound_lot_id === id).map((event) => ({
          eventCode: event.event_type_code, occurredAt: event.occurred_at.toISOString(),
          actorName: event.actor_user?.user_name ?? event.actor_worker?.worker_name ?? null,
        })),
      };
    });
  }
}

/** 박스 수만 고쳐 받은 LOT 은 수량이 라벨과 같다. */
function labelQtyIfChanged(labelQty: string | undefined, lotQty: Prisma.Decimal): number | null {
  return labelQty === undefined || lotQty.equals(labelQty) ? null : Number(labelQty);
}

function lotFinalizeView(facts: LotFinalizeFacts | undefined): Pick<InboundLotMaterialLotView, 'goodsReceived' | 'goodsReceivedQty' | 'dispositionStatusCode'> {
  if (facts === undefined) return { goodsReceived: false, goodsReceivedQty: 0, dispositionStatusCode: null };
  const disposition = facts.inDisposition || facts.pendingOut ? 'IN_PROGRESS' : facts.returned ? 'RETURNED' : facts.statusCode === 'SCRAPPED' ? 'DISPOSED' : null;
  // 취소 요청 중인 입고도 아직 살아 있다(반려되면 남는다).
  return { goodsReceived: facts.posted || facts.cancelPending, goodsReceivedQty: Number(facts.receivedQty), dispositionStatusCode: disposition };
}

function flag(value: boolean | string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  return value === true || value === 'true';
}
