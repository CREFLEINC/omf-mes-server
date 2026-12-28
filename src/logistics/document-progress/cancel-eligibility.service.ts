import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE } from '../../common/errors';
import { INBOUND_RECEIPT_LINE_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { INBOUND_LOT_FINALIZED, finalizedLotsOf } from '../inbound-lot/inbound-lot-finalizable';
import { DOCUMENT_TYPES, LogisticsDocumentType } from './document-type-registry';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { MATERIAL_USE_MESSAGES, NO_MATERIAL_USE, issueMaterialUses } from './issue-material-use';
import { ledgersAfterReceipts, ledgersOfLots } from './receipt-stock-moves';

export type Tx = Prisma.TransactionClient | PrismaService;

/**
 * 입하 LOT 으로 들어온 입하(새 흐름). 문서만 취소하면 P/O 받은 수량만 줄고 LOT 은 남아 적치·최종 마감·ERP 송신까지 된다.
 * 되돌리는 길은 PDA 입하 마감의 마감 취소 → 등록 해제 하나다(사용자 결정 2026-12-20).
 */
export const USE_INBOUND_REOPEN = 'USE_INBOUND_REOPEN';
export const RECEIVED_MESSAGE = '생산 창고가 받은 출고입니다. 생산창고 입고(수령)를 먼저 취소하세요.';
export const REPLACED_MESSAGE = '교환품이 들어와 이어진 반품 출고입니다. 입고 마감 화면에서 교환품 표시를 먼저 빼세요.';
export const IN_TRANSIT_RESOLVED_MESSAGE = '이동 중 남은 양을 분실·되돌림 처리했거나 처리 결재 중인 출고는 취소할 수 없습니다.';
/** 이동 중 남은 양을 줄였거나 줄이려는 처리 — 반려된 처리는 세지 않는다(`movement-difference-target.ts` 의 처리한 양과 같은 기준). */
const LIVE_RESOLUTION = ['DONE', 'PENDING_APPROVAL'];
export const USE_INBOUND_REOPEN_MESSAGE = '이 입하는 PDA 입하 마감에서 되돌립니다. 마감을 취소한 뒤 등록을 해제해 주세요.';

/**
 * `CD-CANCEL-BLOCKED-REASON` 7값 — 실행 오류 코드에서 «같은 문자열»을 가져온다(plan.md §5 규칙 6). `INBOUND_LOT_FINALIZED` 는
 * 요청·실행 409 의 코드와 같다(피처 005 R-24).
 */
export type CancelBlockedReason =
  | typeof ERROR_CODE.SUCCESSOR_EXISTS | typeof ERROR_CODE.ALREADY_CANCELLED
  | typeof ERROR_CODE.CANCEL_IN_PROGRESS | typeof ERROR_CODE.STATE_LOCKED | typeof ERROR_CODE.TYPE_NOT_CANCELABLE
  | typeof INBOUND_LOT_FINALIZED | typeof USE_INBOUND_REOPEN;

/** `CD-DOCUMENT-SUCCESSOR-TYPE` 5값. */
export type DocumentSuccessorType =
  | 'GOODS_RECEIPT' | 'GOODS_ISSUE' | 'PICKING_ORDER' | 'INVENTORY_TRANSACTION' | 'MATERIAL_CONSUMPTION';

/** 계약 `DocumentSuccessor`. `screenId` 는 채울 자료가 없어 영구 생략이다(I-5.md R-12 ⓢ). */
export interface DocumentSuccessorRow {
  successorTypeCode: DocumentSuccessorType;
  successorId: bigint;
  successorNo: string;
  qty: number;
}

export interface CancelEligibility {
  successorCount: number;
  /** 상세 GET 만 쓴다 — `withSuccessorRows` 없으면 빈 배열이다. */
  successors: DocumentSuccessorRow[];
  cancellable: boolean;
  cancelBlockedReasonCode?: CancelBlockedReason;
  cancelApprovalRequestId?: bigint;
  /** ⚠ 취소 경로가 없는 6종은 «대상 행을 안 읽어» 키가 없다 — 호출자가 자기 행에서 채운다(§4-4). */
  statusCode?: string;
  /**
   * 이 문서의 자재 관리 LOT 중 최종 마감된 입하 LOT 소속(R-24) — 있으면 취소 불가(사유 5값 안의 `STATE_LOCKED`)이고,
   * 요청·실행은 409 `INBOUND_LOT_FINALIZED` 다. 비면 키가 없다.
   */
  finalizedLotNos?: string[];
  hasLocationlessReceipt?: true;
  /**
   * 위치로 보낸 출고를 생산 창고가 받았다 — 수령 취소가 먼저다. 이동 중으로 보낸 출고는 받은 양이 이미 이동 중을 떠났고,
   * 이동 중이 아닌 출고도 되돌리면 수령 전표와 적치 지시가 없는 재고를 가리킨 채 남는다.
   */
  received?: true;
  /** 이동 중 남은 양을 분실 · 되돌림으로 처리했다 — 출고를 되돌리면 처리한 양이 두 번 돌아오거나 결재가 갈 곳을 잃는다. */
  inTransitResolved?: true;
  /** 이 반품 출고에 교환품이 이어졌다 — 되돌리면 다시 들어온 자재가 없는 반품의 교환품으로 남는다. */
  replaced?: true;
  usesInboundReopen?: true;
  /** 출고한 자재를 이미 썼거나 옮겼다 — 되돌리기 어려운 사유(`STATE_LOCKED`)가 투입(`SUCCESSOR_EXISTS` · 후속 목록에 투입이 실린다)보다 먼저다. */
  materialUse?: keyof typeof MATERIAL_USE_MESSAGES;
}

const CANCELLED = 'CANCELLED';
const CANCEL_REQUESTED = 'CANCEL_REQUESTED';
/**
 * ⭐⭐ 자리 ⑤(I-23) — 출하가 «소유한» 출고·입고 전표의 원천 유형. 그 전표를 여기서 따로 취소하면
 * **출하는 살아 있는데 재고만 돌아온다**(원장은 소급 정정 불가). 취소는 출하의 `:cancel` 한 길뿐이다.
 * ⛔ 「후속」 축(`SUCCESSOR_EXISTS`)으로 막지 않는다 — 출하는 그 전표의 «상류»이고 후속 유형 enum 5값에
 *    `SHIPMENT` 가 없다. 세기만 하면 `successors:[]` 인데 `successorCount:1` 이라 화면이 보이지 않는
 *    후속을 먼저 취소하라고 안내한다. ⇒ 차단 사유 5값 안의 `STATE_LOCKED` 로 막는다(통보 217 ⓑ —
 *    「상류 문서가 소유한다」는 여섯째 값이 오면 안내가 정확해진다).
 */
const SHIPMENT_OWNER = 'SHIPMENT';
/** 취소를 받아 줄 수 있는 상태 — 시드 `LOGISTICS_DOCUMENT_STATUS` 4값 중 둘. */
const OPEN_STATUSES = ['REGISTERED', 'POSTED'];
/** 원장이 살아 있는 출고 — 이미 취소된 출고의 LOT 은 다시 나가 쓰였을 수 있어 보지 않는다. */
const ISSUED_STATUSES = ['POSTED', CANCEL_REQUESTED];

// 계약이 5값의 우선순위를 안 줬다 — 싼 판정부터(§2 2단계 기준 5) · G-3 안내 순서와 같다(I-5.md §4-4)
const BLOCK_ORDER: readonly CancelBlockedReason[] = [ERROR_CODE.TYPE_NOT_CANCELABLE,
  ERROR_CODE.ALREADY_CANCELLED, ERROR_CODE.CANCEL_IN_PROGRESS, INBOUND_LOT_FINALIZED, USE_INBOUND_REOPEN, ERROR_CODE.STATE_LOCKED, ERROR_CODE.SUCCESSOR_EXISTS];

/**
 * 「이 문서가 만든 LOT」이 있는 유형. ⛔ `GOODS_ISSUE` 에는 LOT 축을 걸지 않는다 — 출고 라인의 LOT 은
 * 출고가 «만든» 것이 아니라 이미 있던 것이라, 세면 모든 출고가 영구히 취소 불가가 된다(I-5.md §4-2).
 */
const LOT_SOURCE_TYPES: readonly LogisticsDocumentType[] = ['INBOUND_RECEIPT', 'GOODS_RECEIPT'];

/** 문서 하류 세 표의 공통 조회 축 — `(source_document_type_code, source_document_id)`. */
type DownstreamWhere = { source_document_type_code: string; source_document_id: bigint; status_code?: { not: string } };

type SuccessorProbe = { count: number; rows: DocumentSuccessorRow[] };

/** 목록은 `successorCount` 만 쓰니 행이 필요 없으면 COUNT 로 끝낸다. */
async function branch<T>(withRows: boolean, count: () => Promise<number>, rows: () => Promise<T[]>, toRow: (found: T) => DocumentSuccessorRow): Promise<SuccessorProbe> {
  if (!withRows) return { count: await count(), rows: [] };
  const mapped = (await rows()).map(toRow);
  return { count: mapped.length, rows: mapped };
}

function row(successorTypeCode: DocumentSuccessorType, successorId: bigint, successorNo: string, qtys: Prisma.Decimal[]): DocumentSuccessorRow {
  return { successorTypeCode, successorId, successorNo, qty: qtys.reduce((s, q) => s + Number(q), 0) };
}

/**
 * 취소 판정 — 조회 2건과 `:request-cancel`·`:cancel` 이 «같은 함수»를 쓴다. 화면이 미리 본 것과
 * 실행 결과가 갈리면 그 화면이 틀린 안내를 한다(plan-api.md §5.1-B · I-5.md §4-1).
 *
 * ⛔ 다른 도메인의 service 를 부르지 않는다 — 열린 승인 요청은 `tx.approval_request` 를 직접 읽는다
 *    (다형 축 `ix_approval_request_target` · I-4.md R-4).
 */
@Injectable()
export class CancelEligibilityService {
  async evaluate(
    tx: Tx,
    typeCode: LogisticsDocumentType,
    documentId: bigint,
    opts?: { withSuccessorRows?: boolean },
  ): Promise<CancelEligibility> {
    const mapping = DOCUMENT_TYPES[typeCode];
    let statusCode: string | undefined;
    let cancelApprovalRequestId: bigint | undefined;
    let ownedByShipment = false;
    let hasLocationlessReceipt = false;
    let received = false;
    let inTransitResolved = false;
    let replaced = false;
    let usesInboundReopen = false;

    if (mapping.cancelable) {
      const document = await this.readDocument(tx, typeCode, documentId);
      // 행이 없으면 404 는 호출자가 «이 함수 앞에서» 낸다(§6-2 ③-1 · 계약은 상세 GET 에만 선언).
      statusCode = document?.status_code;
      ownedByShipment = document?.source_document_type_code === SHIPMENT_OWNER;
      if (typeCode === 'INBOUND_RECEIPT') {
        usesInboundReopen = await tx.inbound_lot.count({
          where: { erp_send_mode_code: 'ON_FINALIZE', inbound_receipt_line: { inbound_receipt_id: documentId } },
        }) > 0;
      }
      if (typeCode === 'GOODS_ISSUE' && document?.source_document_type_code === 'PICKING_ORDER'
        && document.destination_type_code === null) {
        hasLocationlessReceipt = await tx.shopfloor_receipt.count({
          where: { goods_issue_id: documentId, destination_location_id: null },
        }) > 0;
      }
      if (typeCode === 'GOODS_ISSUE') {
        received = await tx.shopfloor_receipt.count({
          where: { goods_issue_id: documentId, status_code: { not: CANCELLED } },
        }) > 0;
      }
      if (typeCode === 'GOODS_ISSUE') replaced = await tx.inbound_lot_replacement.count({ where: { goods_issue_id: documentId } }) > 0;
      if (typeCode === 'GOODS_ISSUE' && document?.in_transit === true) {
        inTransitResolved = await tx.in_transit_resolution.count({
          where: { goods_issue_line: { goods_issue_id: documentId }, status_code: { in: LIVE_RESOLUTION } },
        }) > 0;
      }
      // ⛔ 유형 접두가 필수다 — 없으면 다른 축의 승인이 취소 품의를 대신한다(I-5.md §6-2).
      // 승인이 끝나도 실행 전이면 낸다 — 화면은 이 번호가 있어야 [취소 실행]을 연다.
      const live = statusCode === CANCEL_REQUESTED ? ['PENDING', 'APPROVED'] : ['PENDING'];
      const open = await tx.approval_request.findFirst({
        where: { target_type_code: mapping.entityTypeCode, target_id: documentId, approval_type_code: `${typeCode}_CANCEL`, status_code: { in: live } },
        orderBy: { approval_request_id: 'desc' },
        select: { approval_request_id: true },
      });
      if (open !== null) cancelApprovalRequestId = open.approval_request_id;
    }

    // ⭐ successorCount 는 9종 전건 센다 — 순위 1 조기 종료는 cancellable·사유 코드에만 걸린다.
    //    「후속」 열은 취소 게이트가 아니라 진행현황 열이고 계약이 9종 required 로 뒀다(R-6 ⓐ).
    const found = await this.countSuccessors(tx, typeCode, documentId, opts?.withSuccessorRows === true);
    const use = typeCode === 'GOODS_ISSUE' && statusCode !== undefined && ISSUED_STATUSES.includes(statusCode)
      ? (await issueMaterialUses(tx, [documentId])).get(documentId) ?? NO_MATERIAL_USE
      : NO_MATERIAL_USE;
    found.count += use.consumptions.length;
    if (opts?.withSuccessorRows === true) {
      found.rows.push(...use.consumptions.map((c) => row('MATERIAL_CONSUMPTION', c.material_consumption_id, c.consumption_no, [c.input_qty])));
    }
    const materialUse = use.locked ?? (use.consumptions.length > 0 ? 'CONSUMED' : undefined);
    const finalizedLotNos = mapping.cancelable && LOT_SOURCE_TYPES.includes(typeCode)
      ? (await finalizedLotsOf(tx, await this.lotIds(tx, typeCode, documentId))).map((lot) => lot.lot_no)
      : [];

    const hit: Record<CancelBlockedReason, boolean> = {
      TYPE_NOT_CANCELABLE: !mapping.cancelable,
      ALREADY_CANCELLED: statusCode === CANCELLED,
      // 열린 요청이 없어도 상태만으로 막는다 — 2026-12-20 전에 반려된 문서가 이 상태로 남아 있을 수 있고 요청을 거두면 풀린다.
      CANCEL_IN_PROGRESS: statusCode === CANCEL_REQUESTED || cancelApprovalRequestId !== undefined,
      INBOUND_LOT_FINALIZED: finalizedLotNos.length > 0,
      USE_INBOUND_REOPEN: usesInboundReopen,
      STATE_LOCKED: (statusCode !== undefined && !OPEN_STATUSES.includes(statusCode)) || ownedByShipment || hasLocationlessReceipt || received || inTransitResolved || replaced || use.locked !== undefined,
      SUCCESSOR_EXISTS: found.count > 0,
    };
    const blocked = BLOCK_ORDER.find((code) => hit[code]);

    return {
      successorCount: found.count,
      successors: found.rows,
      cancellable: blocked === undefined,
      ...(blocked === undefined ? {} : { cancelBlockedReasonCode: blocked }),
      ...(cancelApprovalRequestId === undefined ? {} : { cancelApprovalRequestId }),
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(finalizedLotNos.length === 0 ? {} : { finalizedLotNos }),
      ...(hasLocationlessReceipt ? { hasLocationlessReceipt: true } : {}),
      ...(received ? { received: true } : {}),
      ...(inTransitResolved ? { inTransitResolved: true } : {}),
      ...(replaced ? { replaced: true } : {}),
      ...(usesInboundReopen ? { usesInboundReopen: true } : {}),
      ...(materialUse === undefined ? {} : { materialUse }),
    };
  }

  /** 취소 3종의 상태 한 칸. ⛔ 표 이름을 SQL 로 흘리지 않는다 — delegate 를 유형마다 부른다. */
  private async readDocument(
    tx: Tx,
    typeCode: LogisticsDocumentType,
    documentId: bigint,
  ): Promise<{ status_code: string; source_document_type_code?: string | null; destination_type_code?: string | null; in_transit?: boolean } | null> {
    // 원천 유형은 입고·출고만 갖는다 — 입하에는 그 칸이 없다(자리 ⑤ 는 두 유형을 덮는다).
    const select = { status_code: true };
    const withSource = { status_code: true, source_document_type_code: true };
    switch (typeCode) {
      case 'INBOUND_RECEIPT':
        return tx.inbound_receipt.findUnique({ where: { inbound_receipt_id: documentId }, select });
      case 'GOODS_RECEIPT':
        return tx.goods_receipt.findUnique({ where: { goods_receipt_id: documentId }, select: withSource });
      case 'GOODS_ISSUE':
        return tx.goods_issue.findUnique({ where: { goods_issue_id: documentId }, select: { ...withSource, destination_type_code: true, in_transit: true } });
      default:
        return null;
    }
  }

  /** 두 갈래 — 문서 하류 셋(9종 전건) + LOT 축 둘(입하·입고만). 가장 비싼 조회라 맨 뒤에 돈다. */
  private async countSuccessors(tx: Tx, typeCode: LogisticsDocumentType, documentId: bigint, withRows: boolean): Promise<SuccessorProbe> {
    const receiptWhere = this.downstream(typeCode, documentId, 'GOODS_RECEIPT');
    const issueWhere = this.downstream(typeCode, documentId, 'GOODS_ISSUE');
    const pickingWhere = this.downstream(typeCode, documentId, 'PICKING_ORDER');
    const probes = await Promise.all([
      branch(withRows, () => tx.goods_receipt.count({ where: receiptWhere }),
        () => tx.goods_receipt.findMany({ where: receiptWhere, select: { goods_receipt_id: true, goods_receipt_no: true, goods_receipt_line: { select: { receipt_qty: true } } } }),
        (r) => row('GOODS_RECEIPT', r.goods_receipt_id, r.goods_receipt_no, r.goods_receipt_line.map((l) => l.receipt_qty))),
      branch(withRows, () => tx.goods_issue.count({ where: issueWhere }),
        () => tx.goods_issue.findMany({ where: issueWhere, select: { goods_issue_id: true, goods_issue_no: true, goods_issue_line: { select: { issue_qty: true } } } }),
        (r) => row('GOODS_ISSUE', r.goods_issue_id, r.goods_issue_no, r.goods_issue_line.map((l) => l.issue_qty))),
      branch(withRows, () => tx.picking_order.count({ where: pickingWhere }),
        () => tx.picking_order.findMany({ where: pickingWhere, select: { picking_order_id: true, picking_order_no: true, picking_line: { select: { picked_qty: true } } } }),
        (r) => row('PICKING_ORDER', r.picking_order_id, r.picking_order_no, r.picking_line.map((l) => l.picked_qty))),
    ]);
    if (LOT_SOURCE_TYPES.includes(typeCode)) probes.push(...(await this.lotAxis(tx, typeCode, documentId, withRows)));
    return { count: probes.reduce((sum, p) => sum + p.count, 0), rows: probes.flatMap((p) => p.rows) };
  }

  /** 규칙 ② — 취소된 후속은 안 센다. 안 빼면 역순 취소가 영원히 안 풀린다(I-5.md §4-3). */
  private downstream(typeCode: LogisticsDocumentType, documentId: bigint, successor: LogisticsDocumentType): DownstreamWhere {
    const { cancelledStatus } = DOCUMENT_TYPES[successor];
    return {
      source_document_type_code: typeCode,
      source_document_id: documentId,
      ...(cancelledStatus === null ? {} : { status_code: { not: cancelledStatus } }),
    };
  }

  // INVENTORY_TRANSACTION 은 LOT 축이다 — 계약 문자(문서 하류)대로면 언제나 0 (I-5.md §4-2 · 문의 034)
  private async lotAxis(tx: Tx, typeCode: LogisticsDocumentType, documentId: bigint, withRows: boolean): Promise<SuccessorProbe[]> {
    const lotIds = await this.lotIds(tx, typeCode, documentId);
    if (lotIds.length === 0) return [];
    const receipt = typeCode === 'GOODS_RECEIPT';
    const db = tx as Prisma.TransactionClient;
    const [moved] = receipt ? await ledgersAfterReceipts(db, [documentId]) : await ledgersOfLots(db, new Map([[documentId, lotIds]]));
    const movedIds = moved?.transaction_ids ?? [];
    const usedLots = { lot_id: { in: lotIds } };
    const ledgers = await branch(withRows, async () => movedIds.length,
      () => tx.inventory_transaction.findMany({ where: { inventory_transaction_id: { in: movedIds } }, select: { inventory_transaction_id: true, transaction_no: true, inventory_transaction_line: { where: usedLots, select: { qty: true } } } }),
      (r) => row('INVENTORY_TRANSACTION', r.inventory_transaction_id, r.transaction_no, r.inventory_transaction_line.map((l) => l.qty)));
    // 창고에 넣은 LOT 은 출고를 거쳐야 투입된다 — 움직인 원장이 없으면 투입은 재공에 남은 몫을 쓴 것이다.
    if (receipt && ledgers.count === 0) return [ledgers];
    return [ledgers, await branch(withRows, () => tx.material_consumption.count({ where: { ...usedLots, ...COUNTED_CONSUMPTION } }),
      () => tx.material_consumption.findMany({ where: { ...usedLots, ...COUNTED_CONSUMPTION }, select: { material_consumption_id: true, consumption_no: true, input_qty: true } }),
      (r) => row('MATERIAL_CONSUMPTION', r.material_consumption_id, r.consumption_no, [r.input_qty]))];
  }

  /**
   * 「이 문서가 만든 LOT」 — 입고는 라인의 `lot_id`(NOT NULL). 입하는 `lotsOfInboundLines` 규칙: 라인 `lot_id` 가 있으면
   * 그것만, 비었으면 그 라인을 원천으로 한 자재 관리 LOT 전부(피처 005 — 줄 하나에 LOT 여럿).
   */
  private async lotIds(tx: Tx, typeCode: LogisticsDocumentType, documentId: bigint): Promise<bigint[]> {
    if (typeCode === 'INBOUND_RECEIPT') {
      const lines = await tx.inbound_receipt_line.findMany({
        where: { inbound_receipt_id: documentId }, select: { inbound_receipt_line_id: true, lot_id: true },
      });
      const legacy = lines.flatMap((l) => (l.lot_id === null ? [] : [l.lot_id]));
      const sourced = lines.flatMap((l) => (l.lot_id === null ? [l.inbound_receipt_line_id] : []));
      if (sourced.length === 0) return legacy;
      const lots = await tx.lot.findMany({
        where: { source_type_code: INBOUND_RECEIPT_LINE_SOURCE, source_id: { in: sourced } }, select: { lot_id: true },
      });
      return [...legacy, ...lots.map((l) => l.lot_id)];
    }
    const lines = await tx.goods_receipt_line.findMany({ where: { goods_receipt_id: documentId }, select: { lot_id: true } });
    return lines.map((l) => l.lot_id);
  }
}
