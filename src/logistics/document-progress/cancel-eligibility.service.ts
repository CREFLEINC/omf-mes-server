import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { INBOUND_LOT_FINALIZED, finalizedLotsOf } from '../inbound-lot/inbound-lot-finalizable';
import { DocumentSuccessorRow, documentSuccessors, lotsMadeBy, successorRow } from './document-successors';
import { DOCUMENT_TYPES, LogisticsDocumentType } from './document-type-registry';
import { IssueMaterialUse, MATERIAL_USE_MESSAGES, NO_MATERIAL_USE, issueMaterialUses } from './issue-material-use';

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

type BlockFlags = Partial<Record<'ownedByShipment' | 'hasLocationlessReceipt' | 'received' | 'inTransitResolved' | 'replaced' | 'usesInboundReopen', true>>;

interface DocumentRow {
  id: bigint; status_code: string; source_document_type_code?: string | null; destination_type_code?: string | null; in_transit?: boolean;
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
    return (await this.judge(tx, typeCode, [documentId], opts?.withSuccessorRows === true)).get(documentId) as CancelEligibility;
  }

  /** 목록의 한 쪽 — 전표가 몇 장이든 질의 수가 같다. 판정은 `evaluate` 와 한 함수다. */
  evaluateMany(tx: Tx, typeCode: LogisticsDocumentType, documentIds: readonly bigint[]): Promise<Map<bigint, CancelEligibility>> {
    return this.judge(tx, typeCode, [...new Set(documentIds)], false);
  }

  private async judge(db: Tx, typeCode: LogisticsDocumentType, ids: bigint[], withRows: boolean): Promise<Map<bigint, CancelEligibility>> {
    if (ids.length === 0) return new Map();
    const tx = db as Prisma.TransactionClient;
    const { cancelable } = DOCUMENT_TYPES[typeCode];
    const lots = await lotsMadeBy(tx, typeCode, ids);
    const facts = cancelable ? await this.documentFacts(tx, typeCode, ids) : undefined;
    const issued = typeCode === 'GOODS_ISSUE' ? ids.filter((id) => ISSUED_STATUSES.includes(facts?.statusOf.get(id) ?? '')) : [];
    // ⭐ successorCount 는 9종 전건 센다 — 순위 1 조기 종료는 cancellable·사유 코드에만 걸린다.
    //    「후속」 열은 취소 게이트가 아니라 진행현황 열이고 계약이 9종 required 로 뒀다(R-6 ⓐ).
    const [probes, uses, finalized] = await Promise.all([
      documentSuccessors(tx, typeCode, ids, lots, withRows),
      issueMaterialUses(tx, issued),
      cancelable ? finalizedLotsOf(tx, [...lots.values()].flat()) : [],
    ]);
    return new Map(ids.map((id) => {
      const use = uses.get(id) ?? NO_MATERIAL_USE;
      const own = new Set(lots.get(id));
      return [id, this.verdict(cancelable, {
        statusCode: facts?.statusOf.get(id),
        cancelApprovalRequestId: facts?.approvalOf.get(id),
        flags: facts?.flagsOf(id) ?? {},
        use,
        successorCount: probes.reduce((sum, probe) => sum + (probe.counts.get(id) ?? 0), use.consumptions.length),
        successors: withRows ? [
          ...probes.flatMap((probe) => probe.rows),
          ...use.consumptions.map((c) => successorRow('MATERIAL_CONSUMPTION', c.material_consumption_id, c.consumption_no, [c.input_qty])),
        ] : [],
        finalizedLotNos: finalized.flatMap((lot) => (own.has(lot.lot_id) ? [lot.lot_no] : [])),
      })];
    }));
  }

  private verdict(cancelable: boolean, found: {
    statusCode?: string; cancelApprovalRequestId?: bigint; flags: BlockFlags; use: IssueMaterialUse;
    successorCount: number; successors: DocumentSuccessorRow[]; finalizedLotNos: string[];
  }): CancelEligibility {
    const { statusCode, cancelApprovalRequestId, use, finalizedLotNos } = found;
    const { ownedByShipment, ...flags } = found.flags;
    const materialUse = use.locked ?? (use.consumptions.length > 0 ? 'CONSUMED' : undefined);
    const hit: Record<CancelBlockedReason, boolean> = {
      TYPE_NOT_CANCELABLE: !cancelable,
      ALREADY_CANCELLED: statusCode === CANCELLED,
      // 열린 요청이 없어도 상태만으로 막는다 — 2026-12-20 전에 반려된 문서가 이 상태로 남아 있을 수 있고 요청을 거두면 풀린다.
      CANCEL_IN_PROGRESS: statusCode === CANCEL_REQUESTED || cancelApprovalRequestId !== undefined,
      INBOUND_LOT_FINALIZED: finalizedLotNos.length > 0,
      USE_INBOUND_REOPEN: flags.usesInboundReopen === true,
      STATE_LOCKED: (statusCode !== undefined && !OPEN_STATUSES.includes(statusCode)) || ownedByShipment === true
        || [flags.hasLocationlessReceipt, flags.received, flags.inTransitResolved, flags.replaced].includes(true) || use.locked !== undefined,
      SUCCESSOR_EXISTS: found.successorCount > 0,
    };
    const blocked = BLOCK_ORDER.find((code) => hit[code]);

    return {
      successorCount: found.successorCount,
      successors: found.successors,
      cancellable: blocked === undefined,
      ...(blocked === undefined ? {} : { cancelBlockedReasonCode: blocked }),
      ...(cancelApprovalRequestId === undefined ? {} : { cancelApprovalRequestId }),
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(finalizedLotNos.length === 0 ? {} : { finalizedLotNos }),
      ...flags,
      ...(materialUse === undefined ? {} : { materialUse }),
    };
  }

  /** 전표 자신의 상태 · 열린 취소 요청 · 되돌릴 수 없게 하는 기록. 행이 없으면 404 는 호출자가 «이 함수 앞에서» 낸다(§6-2 ③-1). */
  private async documentFacts(tx: Prisma.TransactionClient, typeCode: LogisticsDocumentType, ids: bigint[]) {
    const documents = new Map((await this.readDocuments(tx, typeCode, ids)).map((document) => [document.id, document]));
    const issue = typeCode === 'GOODS_ISSUE';
    const locationless = ids.filter((id) => {
      const document = documents.get(id);
      return issue && document?.source_document_type_code === 'PICKING_ORDER' && document.destination_type_code === null;
    });
    const inTransit = ids.filter((id) => documents.get(id)?.in_transit === true);
    const [approvals, reopen, receipts, replaced, resolved] = await Promise.all([
      // ⛔ 유형 접두가 필수다 — 없으면 다른 축의 승인이 취소 품의를 대신한다(I-5.md §6-2).
      tx.approval_request.findMany({
        where: {
          target_type_code: DOCUMENT_TYPES[typeCode].entityTypeCode, target_id: { in: ids },
          approval_type_code: `${typeCode}_CANCEL`, status_code: { in: ['PENDING', 'APPROVED'] },
        },
        orderBy: { approval_request_id: 'asc' },
        select: { approval_request_id: true, target_id: true, status_code: true },
      }),
      typeCode === 'INBOUND_RECEIPT' ? tx.inbound_lot.findMany({
        where: { erp_send_mode_code: 'ON_FINALIZE', inbound_receipt_line: { inbound_receipt_id: { in: ids } } },
        select: { inbound_receipt_line: { select: { inbound_receipt_id: true } } },
      }) : [],
      issue ? tx.shopfloor_receipt.findMany({
        where: { goods_issue_id: { in: ids } }, select: { goods_issue_id: true, destination_location_id: true, status_code: true },
      }) : [],
      issue ? tx.inbound_lot_replacement.findMany({ where: { goods_issue_id: { in: ids } }, select: { goods_issue_id: true } }) : [],
      inTransit.length > 0 ? tx.in_transit_resolution.findMany({
        where: { goods_issue_line: { goods_issue_id: { in: inTransit } }, status_code: { in: LIVE_RESOLUTION } },
        select: { goods_issue_line: { select: { goods_issue_id: true } } },
      }) : [],
    ]);
    const statusOf = new Map([...documents].map(([id, document]) => [id, document.status_code]));
    // 승인이 끝나도 실행 전이면 낸다 — 화면은 이 번호가 있어야 [취소 실행]을 연다.
    const approvalOf = new Map(approvals
      .filter((request) => request.status_code === 'PENDING' || statusOf.get(request.target_id) === CANCEL_REQUESTED)
      .map((request) => [request.target_id, request.approval_request_id]));
    const sets = {
      ownedByShipment: new Set(ids.filter((id) => documents.get(id)?.source_document_type_code === SHIPMENT_OWNER)),
      hasLocationlessReceipt: new Set(receipts.flatMap((r) => (r.destination_location_id === null && locationless.includes(r.goods_issue_id) ? [r.goods_issue_id] : []))),
      received: new Set(receipts.flatMap((r) => (r.status_code === CANCELLED ? [] : [r.goods_issue_id]))),
      inTransitResolved: new Set(resolved.flatMap((r) => r.goods_issue_line?.goods_issue_id ?? [])),
      replaced: new Set(replaced.map((r) => r.goods_issue_id)),
      usesInboundReopen: new Set(reopen.map((r) => r.inbound_receipt_line.inbound_receipt_id)),
    };
    const flagsOf = (id: bigint): BlockFlags => Object.fromEntries(Object.entries(sets).flatMap(([key, set]) => (set.has(id) ? [[key, true]] : [])));
    return { statusOf, approvalOf, flagsOf };
  }

  /** ⛔ 표 이름을 SQL 로 흘리지 않는다 — delegate 를 유형마다 부른다. */
  private async readDocuments(tx: Prisma.TransactionClient, typeCode: LogisticsDocumentType, ids: bigint[]): Promise<DocumentRow[]> {
    // 원천 유형은 입고·출고만 갖는다 — 입하에는 그 칸이 없다(자리 ⑤ 는 두 유형을 덮는다).
    const withSource = { status_code: true, source_document_type_code: true } as const;
    switch (typeCode) {
      case 'INBOUND_RECEIPT':
        return (await tx.inbound_receipt.findMany({ where: { inbound_receipt_id: { in: ids } }, select: { inbound_receipt_id: true, status_code: true } }))
          .map((r) => ({ ...r, id: r.inbound_receipt_id }));
      case 'GOODS_RECEIPT':
        return (await tx.goods_receipt.findMany({ where: { goods_receipt_id: { in: ids } }, select: { goods_receipt_id: true, ...withSource } }))
          .map((r) => ({ ...r, id: r.goods_receipt_id }));
      case 'GOODS_ISSUE':
        return (await tx.goods_issue.findMany({
          where: { goods_issue_id: { in: ids } }, select: { goods_issue_id: true, ...withSource, destination_type_code: true, in_transit: true },
        })).map((r) => ({ ...r, id: r.goods_issue_id }));
      default:
        return [];
    }
  }
}
