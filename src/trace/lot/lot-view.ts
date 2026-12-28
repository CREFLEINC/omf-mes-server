import { Prisma } from '@prisma/client';

import { toDateString } from '../../common/master';
import { LotRow } from '../../core/lot';
import { LotProgressView } from './lot-progress';
import type { SourceWorkOrderView } from './lot-source-work-order';
import type { WipLotView } from './lot-wip-view';

/**
 * 계약 `Lot`·`LotExternalIdentifier`·`LotHold` 로 옮기는 자리.
 *
 * ⚠ 계약에 있으나 **지금 채울 수 없는 칸**이 둘이다 — 둘 다 `required` 가 아니라 뺀다.
 *   `bomSnapshot` (스냅샷 칸이 물리에 없다) ·
 *   `receiptDispositionCode` (**물리에 컬럼 자체가 없다** · 되돌림 §Z-5)
 */

export type { LotRow };

export interface LotView {
  lotId: number;
  lotNo: string;
  itemId: number;
  lotTypeCode: string;
  plantId: number;
  initialQty: number;
  uomId: number;
  manufacturedAt: string | null;
  expiryDate: string | null;
  sourceTypeCode: string;
  sourceId: number;
  statusCode: string;
  lifecycleStatusCode: string | null;
  parentLotId: number | null;
  completedAt: string | null;
  /** 미달로 완료한 생산 LOT 의 사유 — W/O 마감이 W/O 칸을 다시 써도 남는다(결함 14). */
  completionVarianceReasonCode: string | null;
  remarks: string | null;
  held: boolean;
  /** 생산 LOT 을 발행한 W/O — 목록·단건 조회가 얹는다(`lot-source-work-order.ts`). W/O 가 만든 LOT 이 아니면 null. */
  sourceWorkOrder?: SourceWorkOrderView | null;
  /** 속한 입하 LOT(피처 005) — 입하 전·자재가 아닌 LOT 은 null. */
  inboundLotId: number | null;
  inboundLotNo: string | null;
  /** 패키징(피처 005 R-4) — 셋 다 있을 때만, 아니면 null. */
  package: { uomId: number; uomCode: string; uomName: string; count: number; qtyPerPackage: number } | null;
  /** ⚠ `withProgress=true` 로 «부른 조회»만 채운다 — 계약이 ⌜목록에서는 LOT 마다 세게 되므로
   *  기본은 끈다⌝ 라 적었고, 끈 요청에는 키 자체가 없다. `lotView()` 는 이 칸을 만들지 않고
   *  부르는 쪽(`lot.service.ts`)이 얹는다. */
  /** 입고 두 칸은 `productReceivable`(PDA 제품 입고의 기본 수량). */
  progress?: LotProgressView & { receivableQty: number; receivedQty: number };
  /** 반제품(WIP) 칸 셋(피처 016) — 목록·단건 조회가 얹는다(`lot-wip-view.ts`). 반제품이 아니면 null. */
  producedOperation?: WipLotView['producedOperation'];
  wipProducedQty?: number | null;
  wipRemainingQty?: number | null;
  /** 반제품 수량 내역(피처 018 FR-019) — 단건 조회의 반제품만. */
  wipInputQty?: number;
  wipInputByPath?: { SCAN: number; LIST: number; ADMIN_CONFIRM: number; LEGACY: number };
  wipChainedQty?: number;
  wipAdjustedQty?: number;
  producedOn?: string | null;
  /** 4M 변경품(장부 P-86 · omf-all-around#63) — 목록 조회만 싣는다. 변경품이 아니면 키가 없다. POP 투입 스캔이 읽는다. */
  fourMChange?: { changeTypeCode?: string; remarks?: string };
}

export interface ExternalIdentifierView {
  lotExternalIdentifierId: number;
  lotId: number;
  identifierTypeCode: string;
  externalIdentifier: string;
  partnerId: number | null;
  /**
   * ⛔ 값이 없으면 **칸째 뺀다.** `type` 에 `null` 이 있는데 `enum` 에는 없어 `null` 이
   * 계약 스스로를 통과하지 못한다 — 전 계약에 같은 모양이 16곳이다(되돌림 §Y-1 · 문의 5번).
   */
  externalSystemCode?: string;
}

export interface HoldView {
  lotHoldId: number;
  lotId: number;
  lotNo: string;
  itemId: number;
  holdQty: number | null;
  uomId: number | null;
  reasonCode: string;
  releaseCondition: string | null;
  statusCode: string;
  heldBy: number | null;
  /** 단말(POP · PDA)에서 건 보류의 작업자 — PDA 가 사번을 견줘 등록 취소를 보인다. */
  heldWorkerNo: string | null;
  heldWorkerName: string | null;
  heldAt: string;
  releasedBy: number | null;
  releasedWorkerName: string | null;
  releasedAt: string | null;
  releaseReasonCode: string | null;
  remarks: string | null;
  /** ⛔ 널 금지 — 마이그 «전»에 태어난 행은 NULL 이라 키 자체를 뺀다(아래 `holdView` 참고). */
  lotStatusCode?: string;
}

export interface LotDetail {
  lot: LotView;
  externalIdentifiers: ExternalIdentifierView[];
  holds: HoldView[];
}

/**
 * 입하 LOT 번호·패키징 단위 코드는 관계에서 읽는다 — 읽는 쪽이 `LOT_VIEW_RELATIONS` 를 함께 include 한다.
 * 관계를 안 실은 자리(완료 처리 응답 — 생산 LOT 이라 둘 다 없다)는 null 로 떨어진다.
 */
export const LOT_VIEW_RELATIONS = {
  inbound_lot: { select: { inbound_lot_no: true } },
  package_uom: { select: { uom_code: true, uom_name: true } },
} as const;

type LotViewRow = LotRow & {
  inbound_lot?: { inbound_lot_no: string } | null;
  package_uom?: { uom_code: string; uom_name: string } | null;
};

export function lotView(row: LotViewRow): LotView {
  return {
    lotId: Number(row.lot_id),
    lotNo: row.lot_no,
    itemId: Number(row.item_id),
    lotTypeCode: row.lot_type_code,
    plantId: Number(row.plant_id),
    initialQty: Number(row.initial_qty),
    uomId: Number(row.uom_id),
    manufacturedAt: row.manufactured_at?.toISOString() ?? null,
    expiryDate: toDateString(row.expiry_date),
    sourceTypeCode: row.source_type_code,
    sourceId: Number(row.source_id),
    statusCode: row.status_code,
    lifecycleStatusCode: row.lifecycle_status_code,
    parentLotId: id(row.parent_lot_id),
    completedAt: row.completed_at?.toISOString() ?? null,
    completionVarianceReasonCode: row.completion_variance_reason_code,
    remarks: row.remarks,
    // 「해제되지 않은」 보류가 하나라도 있으면 잡혀 있다.
    held: row.lot_hold.some((hold) => hold.released_at === null),
    inboundLotId: id(row.inbound_lot_id),
    inboundLotNo: row.inbound_lot?.inbound_lot_no ?? null,
    package: row.package_uom_id === null || row.package_count === null || row.qty_per_package === null ? null : {
      uomId: Number(row.package_uom_id),
      uomCode: row.package_uom?.uom_code ?? '',
      uomName: row.package_uom?.uom_name ?? '',
      count: row.package_count,
      qtyPerPackage: Number(row.qty_per_package),
    },
  };
}

export function identifierView(
  row: Prisma.lot_external_identifierGetPayload<object>,
): ExternalIdentifierView {
  return {
    lotExternalIdentifierId: Number(row.lot_external_identifier_id),
    lotId: Number(row.lot_id),
    identifierTypeCode: row.identifier_type_code,
    externalIdentifier: row.external_identifier,
    partnerId: id(row.partner_id),
    ...(row.external_system_code === null
      ? {}
      : { externalSystemCode: row.external_system_code }),
  };
}

/**
 * 보류 줄은 LOT 의 번호·품목·판정을 함께 보인다 — 화면이 마스터를 다시 부르지 않게.
 *
 * ⭐⭐ **R-9 판정(I-20 §0 #1 · PR ②a 와 같은 커밋)** — `lotStatusCode` 는 이전에 `lot.status_code`
 * (LOT 의 «지금» 상태)로 채웠다. 계약 `LotHold.lotStatusCode` 의 뜻은 「이 보류가 «걸었을 때»
 * LOT 이 간 상태」(`:4035`, 등록 도착)라 다른 사실이다 — 보류가 걸린 뒤 LOT 이 다시 옮겨지면
 * `lot.status_code` 는 바뀌지만 「걸었을 때 간 상태」는 안 바뀐다. `GET /quality/lot-holds/{id}`
 * (같은 계약 칸)는 물리 칸 `lot_hold.target_lot_status_code`(M-f)로 채운다 — 두 자리를
 * 같은 뜻으로 맞추려면 여기도 그 칸을 써야 한다.
 * ⚠ **마이그 전에 태어난 행은 그 칸이 NULL** 이다(백필 0). ⭐ **PR ③a 부터 `core/lot`
 * (`lot-registry.service.ts` → `holdWithin`)가 그 칸을 채우므로 «오늘 새로 만든» 보류는 값을
 * 갖는다** — NULL 로 남는 것은 그 이전에 태어난 행뿐이다. 예전에는
 * `lot.status_code` 값이 항상 실려 있었지만, 지금은 그 행들이 **키 생략**으로 후퇴한다. 계약
 * 위반은 아니다(`lotStatusCode` 는 `LotHold.required` 밖 — 실측 확인됨). 실측 전에는
 * `test/trace-lot.e2e-spec.ts` 가 이 칸의 값을 어디서도 단언하지 않았다 — 이번 커밋이 회귀
 * 테스트를 새로 더했다(같은 파일 「R-9」 표시 · 키 생략과 등록 시점 값 고정을 함께 잠근다).
 * // 결정 — 통보 079(근거·대안 비교는 I-20 PR ②a 본문)
 */
const HOLD_WORKER = { select: { worker_no: true, worker_name: true } } as const;
/** LOT 에 딸린 보류를 읽을 때의 include — 건 · 닫은 작업자를 함께 읽는다. */
export const HOLD_INCLUDE = { held_worker: HOLD_WORKER, released_worker: HOLD_WORKER } as const;

export type HoldRow = Prisma.lot_holdGetPayload<{ include: typeof HOLD_INCLUDE }>;

export function holdView(row: HoldRow, lot: LotRow): HoldView {
  const target = row.target_lot_status_code;
  return {
    lotHoldId: Number(row.lot_hold_id),
    lotId: Number(row.lot_id),
    lotNo: lot.lot_no,
    itemId: Number(lot.item_id),
    holdQty: row.hold_qty === null ? null : Number(row.hold_qty),
    uomId: id(row.uom_id),
    reasonCode: row.reason_code,
    releaseCondition: row.release_condition,
    statusCode: row.status_code,
    heldBy: id(row.held_by),
    heldWorkerNo: row.held_worker?.worker_no ?? null,
    heldWorkerName: row.held_worker?.worker_name ?? null,
    heldAt: row.held_at.toISOString(),
    releasedBy: id(row.released_by),
    releasedWorkerName: row.released_worker?.worker_name ?? null,
    releasedAt: row.released_at?.toISOString() ?? null,
    releaseReasonCode: row.release_reason_code,
    remarks: row.remarks,
    ...(target === null || target === undefined ? {} : { lotStatusCode: target }),
  };
}

function id(value: bigint | null): number | null {
  return value === null ? null : Number(value);
}
