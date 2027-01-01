import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { BOM_COMPONENT_SELECT } from '../../core/bom';
import { PRODUCTION_LOT_TYPE, WIP_LOT_TYPE } from '../../core/lot';
import { workOrderIssueLines } from '../../core/material-issue/work-order-issues';
import { PrismaService } from '../../prisma/prisma.service';
import { BagSource, assertNotInputByTransfer, judgeBagTakeover, judgeIssuedBag } from './bag-takeover';
import { holdsReceivedLot } from '../work-order/close-adjustment/close-adjustment-transfer';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';
import { NO_IN_PROCESS_STOCK_MESSAGE, hasInProcessStock } from './in-process-input';
import { LOT_NORMAL } from './material-consumption.constants';
import { regrindComponentOf } from './regrind-input';
import { assertWipInput } from './wip-input';

/**
 * 투입 판정 가운데 수량·단위를 보지 않는 것 — 투입 등록(`material-consumption.service.ts`)과 스캔 직후 미리 판정(`input-check.ts`)이
 * 같이 쓴다(사용자 결정 2026-12-16). 두 자리가 어긋나면 스캔에서 통과한 LOT 이 보낼 때 거절된다.
 */

/** 「자재 투입 스캔」을 끈 공정의 자재 LOT 투입 거절 문구(피처 017 FR-028 · 018 FR-014·015 · contracts §1). 반제품 투입은 받는다. */
export const MATERIAL_LOT_TYPE = 'MATERIAL';
export const INPUT_SCAN_OFF_MESSAGE = '이 공정은 자재 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다';
/** 018 배포 전 W/O(반제품 대조 대상 아님)의 「자재 투입 스캔」 끔 공정은 반제품도 받지 않는다 — 옛 자동 연결로 잇는다(K-2). */
export const LEGACY_WIP_SCAN_OFF_MESSAGE = '배포 전 W/O라 반제품은 자재 사용을 확정할 때 앞 공정에서 자동으로 잇습니다';
/** 그 W/O 로 출고되지도 넘겨받지도 않은 자재 LOT 투입 거절 문구(피처 020 FR-021 · contracts §5). POP 이 서버 문구를 그대로 보인다. */
export const NOT_ISSUED_LOT_MESSAGE = '투입할 수 없는 자재입니다 — 이 작업지시로 출고된 자재 LOT 이 아닙니다.';
/** 작업 시작 거절과 같은 문구다 — 편성 수정이 배포된 W/O 를 취소해도 목록을 새로 읽기 전의 POP 은 그 W/O 를 보인다(사용자 결정 2026-12-16). */
export const CANCELLED_WORK_ORDER_MESSAGE = '취소된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.';

/**
 * PDA 투입에만 거는 조건(사용자 결정 2026-12-26) — POP·관리웹 투입은 이 값이 없다.
 * `warehouseIds` 는 그 PDA 에 지정된 창고 전부다(지금 작업 창고만이 아니다 — 한 W/O 의 자재가 생산 창고 여러 곳에서 온다).
 */
export interface MobileInput { warehouseIds: readonly bigint[] }
export const MOBILE_NOT_STARTED_MESSAGE = '작업을 시작하지 않은 작업지시입니다. POP 에서 작업을 시작한 뒤 투입하세요.';
export const MOBILE_OTHER_WAREHOUSE_MESSAGE = '이 기기에 지정되지 않은 창고의 자재입니다. 그 창고가 지정된 기기나 POP 에서 투입하세요.';

/**
 * PDA 는 작업 중인(열린 작업 세션이 있는) W/O 에만 투입한다 — PDA 로는 작업을 시작할 수 없고, 투입 취소도 작업 중에만 된다.
 * POP 은 보지 않는다 — 오프라인 큐에 쌓였다가 세션이 끝난 뒤 오는 투입을 받아야 한다.
 */
export async function assertMobileStarted(db: Pick<Prisma.TransactionClient, 'work_session'>, workOrderId: bigint): Promise<void> {
  if ((await db.work_session.count({ where: { work_order_id: workOrderId, ended_at: null } })) > 0) return;
  throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, MOBILE_NOT_STARTED_MESSAGE));
}

/** PDA 는 자기에게 지정된 창고의 재고만 움직인다(사용자 결정 2026-12-09) — 출고하지 않은 봉지를 서버가 대신 출고할 창고가 그 PDA 의 창고여야 한다. */
export function assertMobileWarehouse(takeover: BagSource | null, mobile: MobileInput): void {
  if (takeover === null || mobile.warehouseIds.includes(takeover.warehouseId)) return;
  throw one(field('lotId', ERROR_CODE.INVALID, MOBILE_OTHER_WAREHOUSE_MESSAGE));
}

/** 취소된 W/O 는 투입을 받지 않는다. 그 밖의 상태는 보지 않는다 — 마감 뒤 정정 투입은 최종 마감 판정이 맡는다. */
export function assertNotCancelled(statusCode: string): void {
  if (statusCode === 'CANCELLED') throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, CANCELLED_WORK_ORDER_MESSAGE));
}

export const INPUT_WORK_ORDER_SELECT = {
  work_order_id: true,
  item_id: true,
  status_code: true,
  wip_reconcile: true,
  order_qty: true,
  work_order_type_code: true,
  routing_operation_id: true,
  production_plan: { select: { bom_id: true, bom: { select: { base_qty: true } }, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
  routing_operation: { select: { process_id: true, routing_id: true, operation_seq: true, material_input_managed: true } },
} satisfies Prisma.work_orderSelect;
export type InputWorkOrder = Prisma.work_orderGetPayload<{ select: typeof INPUT_WORK_ORDER_SELECT }>;

export const INPUT_LOT_SELECT = {
  lot_id: true, item_id: true, status_code: true, lot_type_code: true, source_type_code: true, source_id: true, uom_id: true,
} satisfies Prisma.lotSelect;
export type InputLot = Prisma.lotGetPayload<{ select: typeof INPUT_LOT_SELECT }>;

/** LOT 이 있고 · 품목이 맞고 · 정상인가. */
export function inputLotError(lot: InputLot | null, itemId: bigint | undefined): ErrorItem | null {
  if (lot === null) return field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.');
  // LOT 과 품목이 갈리면 계보의 출발점이 거짓이 된다(§3-4 ⓓ).
  if (lot.item_id !== itemId) return field('lotId', ERROR_CODE.INVALID, '품목이 다른 LOT 입니다.');
  // `P-02-03` §5-2 ⌜`NORMAL` → 투입 가능 · 나머지 셋은 ⛔ 차단⌝.
  if (lot.status_code !== LOT_NORMAL) return field('lotId', ERROR_CODE.INVALID, '투입할 수 없는 상태의 LOT 입니다.');
  return null;
}

export interface InputComponent { bomComponentId: bigint; virginItemId?: bigint }

/** 그 공정이 이 품목을 받는가 — 투입 스캔 설정 → 반제품이면 앞 공정, 아니면 BOM 줄(재생재 포함). */
export async function judgeInputItem(
  prisma: PrismaService, workOrder: InputWorkOrder, lot: InputLot,
): Promise<{ wip: boolean; plan: NonNullable<InputWorkOrder['production_plan']>; component: InputComponent | null }> {
  assertNotCancelled(workOrder.status_code);
  // ⓒ 긴급 W/O 는 오늘 발행되지 않는다 — I-6·문의 040. 계약 ⌜못 찾으면 거절⌝ 에 「길이 없음」도 든다.
  // 계획만 보면 된다 — `bom_id`·`production_order.plant_id` 가 둘 다 NOT NULL 이라 갈래가 하나다.
  // 반제품은 BOM 이 아니라 같은 품목·바로 앞 공정으로 받는다(피처 016 R-3). 나머지(작업자·상태·멱등·계보)는 자재와 같다.
  const wip = lot.lot_type_code === WIP_LOT_TYPE;
  // 「자재 투입 스캔」 끔 공정은 자재 LOT 을 받지 않는다 — 최종 마감이 W/O 출고로 매칭한다(017 FR-028 · 018 FR-015). 백플러시는 이 길을 타지 않는다.
  // 반제품은 반제품 대조 대상 W/O 면 늘 받는다(018 FR-004). 배포 전·연동 W/O 는 지금처럼 막고 옛 자동 연결로 잇는다(K-2).
  if (!workOrder.routing_operation.material_input_managed) {
    if (!wip) throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, INPUT_SCAN_OFF_MESSAGE));
    if (!workOrder.wip_reconcile || await isTrackingSystemWorkOrder(prisma, workOrder.work_order_id)) {
      throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, LEGACY_WIP_SCAN_OFF_MESSAGE));
    }
  }
  const plan = workOrder.production_plan;
  if (plan === null) throw one(field('itemId', ERROR_CODE.INVALID, '자재 명세를 풀 계획이 없습니다(문의 040).'));
  if (wip) await assertWipInput(prisma, workOrder, lot);
  return { wip, plan, component: wip ? null : await componentOf(prisma, plan.bom_id, lot.item_id) };
}

/**
 * 자재 투입의 BOM 줄 — 오투입 판정이다. BOM 에 없는 품목이면 그 품목을 재생재로 둔 신재의 줄로 받는다(`virginItemId` 는 그때만).
 */
async function componentOf(prisma: PrismaService, bomId: bigint, itemId: bigint): Promise<InputComponent> {
  // 같은 품목이 두 줄이면 `sequence_no` 첫 줄 — 품목 유일 제약이 없다(`uq_bom_component` 는 순번 축).
  const component = await prisma.bom_component.findFirst({
    where: { bom_id: bomId, component_item_id: itemId },
    orderBy: { sequence_no: 'asc' },
    select: BOM_COMPONENT_SELECT,
  });
  if (component !== null) return { bomComponentId: component.bom_component_id };
  // ⭐ 오투입 판정은 이것과 출고 귀속(피처 020 FR-021) 둘이다 — 교차 투입은 기록만 한다(§3-3).
  // ⛔ `component.uom_id` 와 `uomId` 를 대조하지 않는다 — 계약이 두 칸의 관계를 안 적었다(I-10 R-7).
  const regrind = await regrindComponentOf(prisma, bomId, itemId);
  if (regrind === null) throw one(field('itemId', ERROR_CODE.INVALID, '자재 명세에 없는 품목입니다.'));
  return regrind;
}

/** 그 W/O 가 가진 LOT 인가 — 출고 · 받은 넘김 · 재공에 있는 생산 LOT. 아니면 자재를 가져올 곳(`takeover`)을 준다. 미리 판정은 `inputQty` 가 null 이다. */
export async function judgeInputSource(
  prisma: PrismaService | Prisma.TransactionClient, workOrderId: bigint, lot: InputLot, inputQty: Prisma.Decimal | null,
): Promise<{ receivedByTransfer: boolean; inProcess: boolean; takeover: BagSource | null }> {
  // 자재 LOT 은 W/O 로 출고된 것이어야 한다 — 수량은 견주지 않는다(양은 최종 마감 대조가 본다 · 피처 020 FR-021·I-9).
  // 출고 취소와의 경합은 드물어 트랜잭션 안에서 다시 보지 않는다(R-6).
  // 추적 시스템 연동 W/O 는 검사하지 않는다 — 출고 요청 경로가 없고 자재는 백플러시로 나간다(FR-022c).
  // 자재 투입 스캔 끔 공정의 자재 LOT 은 `judgeInputItem` 이 이미 STATE_LOCKED 로 막아 여기까지 오지 않는다.
  const noIssue = lot.lot_type_code !== WIP_LOT_TYPE && !(await isTrackingSystemWorkOrder(prisma, workOrderId))
    && (await workOrderIssueLines(prisma, workOrderId, { lotIds: [lot.lot_id] })).length === 0;
  // 넘겨받은 LOT 도 받는다(사용자 결정 2026-12-10) — 출고도 받은 넘김도 없을 때만 거절한다.
  const receivedByTransfer = noIssue && (await holdsReceivedLot(prisma, workOrderId, lot.lot_id));
  if (lot.lot_type_code === MATERIAL_LOT_TYPE && !(await isTrackingSystemWorkOrder(prisma, workOrderId))) {
    const takeover = noIssue && !receivedByTransfer
      ? await judgeBagTakeover(prisma, workOrderId, lot) : await judgeIssuedBag(prisma, workOrderId, lot, inputQty);
    if (takeover !== null) return { receivedByTransfer: false, inProcess: false, takeover };
  }
  const unissued = noIssue && !receivedByTransfer;
  // 출고되지 않은 LOT 이라도 재공에 있는 생산 LOT 은 받는다 — 창고에 넣기 전이라 출고할 것이 없다(사용자 결정 2026-12-08).
  // 이 W/O 로 출고된 LOT 은 지금처럼 출고분으로 본다(재공을 빼지 않는다).
  const inProcess = unissued && lot.lot_type_code === PRODUCTION_LOT_TYPE && (await hasInProcessStock(prisma, lot.lot_id));
  if (unissued && !inProcess) {
    throw one(field('lotId', ERROR_CODE.INVALID, lot.lot_type_code === PRODUCTION_LOT_TYPE ? NO_IN_PROCESS_STOCK_MESSAGE : NOT_ISSUED_LOT_MESSAGE));
  }
  if (!unissued) await assertNotInputByTransfer(prisma, workOrderId, lot.lot_id, inputQty);
  return { receivedByTransfer, inProcess, takeover: null };
}
