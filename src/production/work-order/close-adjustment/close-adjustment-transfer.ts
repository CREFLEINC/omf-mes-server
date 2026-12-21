import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../../common/errors';
import { regrindOf } from '../../../core/bom';
import { MaterialIssueRepicker } from '../../../core/material-issue/repick';
import { NumberingService } from '../../../core/numbering';
import { localDate } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';
import { loadIssuedLots } from '../issued-lots';
import { bomComponents } from '../release-plan';
import { ADJUSTMENT_KIND, inputStateOf } from './close-adjustment-rules';

/**
 * W/O 자재 넘김(사용자 결정 2026-12-10) — 라인에 남은 자재 LOT 을 같은 라인의 다음 W/O 로 넘긴다. 재고는 움직이지 않는다.
 * 받는 W/O 는 같은 라인 · 배포됨 · 최종 마감 전 · 자재 명세에 그 품목이 있어야 한다. 추적 시스템 연동 W/O 는 출고 요청 경로가
 * 없어 보내지도 받지도 않는다.
 */

type Db = Prisma.TransactionClient;
/** 배포 전 W/O 는 라인·일정이 아직 바뀔 수 있어 받지 않는다. */
export const RECEIVABLE: readonly string[] = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];

export const TRANSFER_MESSAGES = {
  TARGET_REQUIRED: '이관 받을 작업지시를 선택하세요',
  TARGET_ONLY_TRANSFER: '받는 작업지시는 이관에만 적습니다',
  TARGET_MISSING: '없는 MES W/O 입니다.',
  SAME: '같은 작업지시로는 이관할 수 없습니다',
  LINE: '같은 라인의 작업지시로만 이관할 수 있습니다',
  STATUS: '배포된 작업지시로만 이관할 수 있습니다(배포 · 진행 · 중단)',
  TRACKING: '추적 시스템 연동 작업지시는 자재를 이관하거나 받을 수 없습니다',
  NOT_IN_BOM: '받는 작업지시의 자재 명세에 없는 품목입니다',
  TARGET_FINALIZED: '받는 작업지시가 최종 마감돼 이관할 수 없습니다',
  ALREADY: '이 LOT 은 이미 다른 작업지시로 이관했습니다. 취소한 뒤 다시 이관하세요',
  exceeded: (available: string) => `남은 양보다 많이 이관할 수 없습니다 (가능 ${available})`,
  IN_USE: '받은 작업지시가 이 LOT 을 이미 투입·반납·폐기했거나 다시 이관해 취소할 수 없습니다',
  BLOCKED: '불량·보류·검사 대기 중인 LOT 은 다른 W/O 로 이관할 수 없습니다. 반납하거나 폐기하세요.',
} as const;

/**
 * 이관할 수 없는 LOT 과 그 까닭 — 풀리지 않은 보류(`HELD`)가 LOT 판정보다 먼저다. 정상 LOT 은 빠진다(사용자 결정 2026-12-21).
 * 불량 자재가 다음 W/O 로 가면 투입 스캔 끈 공정의 최종 마감이 받은 양을 쓴 자재로 맞춰 계보에 불량 자재가 남는다.
 */
export async function transferBlockedByLot(db: Db, lotIds: readonly bigint[]): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const lots = await db.lot.findMany({ where: { lot_id: { in: [...lotIds] }, status_code: { not: 'NORMAL' } }, select: { lot_id: true, status_code: true } });
  const holds = await db.lot_hold.findMany({ where: { lot_id: { in: [...lotIds] }, released_at: null }, select: { lot_id: true } });
  const blocked = new Map(lots.map((lot) => [lot.lot_id, lot.status_code]));
  for (const hold of holds) blocked.set(hold.lot_id, 'HELD');
  return blocked;
}

const invalid = (message: string) => one(field('toWorkOrderId', ERROR_CODE.INVALID, message));

export const TARGET_SELECT = {
  work_order_id: true, production_line_id: true, status_code: true, work_order_type_code: true, routing_operation_id: true,
  production_plan: { select: { bom_id: true, created_automatically: true } },
} satisfies Prisma.work_orderSelect;
type TargetRow = Prisma.work_orderGetPayload<{ select: typeof TARGET_SELECT }>;

/** 받을 수 없는 까닭(없으면 null) — 등록 판정과 후보 조회(`transfer-targets`)가 같이 쓴다. 최종 마감은 부르는 쪽이 본다. */
export async function targetRefusal(db: Db, from: TargetRow, to: TargetRow, itemId: bigint): Promise<string | null> {
  if (to.work_order_id === from.work_order_id) return TRANSFER_MESSAGES.SAME;
  if (from.production_line_id === null || from.production_line_id !== to.production_line_id) return TRANSFER_MESSAGES.LINE;
  if (!RECEIVABLE.includes(to.status_code)) return TRANSFER_MESSAGES.STATUS;
  // 추적 시스템 연동 W/O(자동 생성 계획)는 출고 요청 경로가 없다 — `isTrackingSystemWorkOrder` 와 같은 뜻.
  if (from.production_plan?.created_automatically === true || to.production_plan?.created_automatically === true) return TRANSFER_MESSAGES.TRACKING;
  const components = to.production_plan === null ? [] : await bomComponents(db, to, to.production_plan.bom_id);
  if (components.some((component) => component.component_item_id === itemId)) return null;
  // 재생재는 받는 W/O 의 신재 줄을 대신한다(사용자 결정 2026-12-16).
  return (await regrindOf(db, components.map((component) => component.component_item_id))).has(itemId) ? null : TRANSFER_MESSAGES.NOT_IN_BOM;
}

/** 받는 W/O 판정 — `lock` 이면 받는 W/O 행을 `FOR SHARE` 로 잡아 그 W/O 최종 마감과 줄을 세운다(`assertNotFinalized` 와 같은 방식). */
export async function assertTransferTarget(db: Db, fromId: bigint, toId: bigint, itemId: bigint, lock: boolean): Promise<void> {
  if (toId === fromId) throw invalid(TRANSFER_MESSAGES.SAME);
  const rows = await db.work_order.findMany({ where: { work_order_id: { in: [fromId, toId] } }, select: TARGET_SELECT });
  const from = rows.find((row) => row.work_order_id === fromId);
  const to = rows.find((row) => row.work_order_id === toId);
  if (from === undefined || to === undefined) throw invalid(TRANSFER_MESSAGES.TARGET_MISSING);
  const refusal = await targetRefusal(db, from, to, itemId);
  if (refusal !== null) throw invalid(refusal);
  const finalized = lock
    ? await db.$queryRaw<{ finalized: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = w.work_order_id) AS finalized
          FROM production.work_order w WHERE w.work_order_id = ${toId} FOR SHARE OF w`
    : [{ finalized: (await db.work_order_final_close.count({ where: { work_order_id: toId } })) > 0 }];
  if (finalized[0]?.finalized === true) throw one(field('toWorkOrderId', ERROR_CODE.STATE_LOCKED, TRANSFER_MESSAGES.TARGET_FINALIZED));
}

/**
 * 넘김 취소 판정 — 받은 W/O 가 그 LOT 을 아직 건드리지 않았어야 한다(투입 스캔·투입 확인·채움·반납·되돌림·폐기·퍼지·다시 넘김 없음).
 * 쓴 뒤에 취소하면 받은 W/O 에 근거 없는 투입이 남는다. 받은 W/O 가 최종 마감됐어도 막는다.
 */
export async function assertTransferCancellable(tx: Db, toId: bigint, lotId: bigint): Promise<void> {
  const [{ finalized }] = await tx.$queryRaw<{ finalized: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = w.work_order_id) AS finalized
      FROM production.work_order w WHERE w.work_order_id = ${toId} FOR SHARE OF w`;
  if (finalized) throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, TRANSFER_MESSAGES.TARGET_FINALIZED));
  const tally = (await loadIssuedLots(tx, toId)).lots.find((lot) => lot.lotId === lotId)?.tally;
  if (tally === undefined) return;
  const touched = inputStateOf(tally) !== 'NONE' || tally.purged?.greaterThan(0) === true
    || [tally.fieldReturn, tally.warehouseReturn, tally.stockReturn, tally.scrapped, tally.transferredOut].some((qty) => qty.greaterThan(0));
  if (touched) throw new ConflictException('user', TRANSFER_MESSAGES.IN_USE, { code: 'TRANSFER_IN_USE' });
}

/**
 * 그 W/O 가 그 LOT 을 넘겨받아 가지고 있는가(취소 안 된 넘김) — 투입 스캔이 출고 귀속 대신 본다.
 * `lock` 이면 LOT 을 `FOR SHARE` 로 잡는다 — 넘김 취소(`FOR NO KEY UPDATE`)와 줄을 서서, 취소된 넘김에 투입이 남지 않는다.
 */
export async function holdsReceivedLot(db: Pick<Db, '$queryRaw' | 'work_order_close_adjustment'>, workOrderId: bigint, lotId: bigint, lock = false): Promise<boolean> {
  if (lock) await db.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR SHARE`;
  const live = await db.work_order_close_adjustment.count({
    where: { to_work_order_id: workOrderId, lot_id: lotId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null },
  });
  return live > 0;
}

const logger = new Logger('TransferRepick');

/**
 * 받은 W/O 의 요청을 창고에서 다시 집게 한다 — 넘김이 취소됐거나 이관 예정이 모자란 채 확정됐을 때(C안). 열린 지시가 없는
 * 배포 요청마다 피킹 지시를 한 장 낸다(머리만 · 재고가 없어도 · 품목 단위 피킹 1단계 ③). 열린 지시가 있으면 그 지시의 품목 화면이 늘어난 양을 보인다.
 * 취소·확정은 이미 끝난 뒤라 여기서 실패해도 되돌리지 않는다 — 로그만 남기고 다음 계기(보충 수령 · 지시서 완료)에 다시 본다.
 * 요청마다 자기 트랜잭션이다(채번이 밖).
 */
export async function repickWorkOrderRequests(
  deps: { prisma: PrismaService; numbering: NumberingService; repicker: MaterialIssueRepicker }, workOrderId: bigint, appUserId: number | null,
): Promise<void> {
  const requests = await deps.prisma.material_issue_request.findMany({
    where: { work_order_id: workOrderId, status_code: 'REGISTERED', closed_at: null, whole_lot: true },
    orderBy: { material_issue_request_id: 'asc' },
    select: { material_issue_request_id: true, source_warehouse: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } },
  });
  for (const request of requests) {
    const source = request.source_warehouse;
    if (source === null) continue;
    try {
      // 열린 지시가 있으면 그 지시가 남은 양을 맡는다 — 번호를 받기 전에 걸러 결번을 줄인다.
      const open = await deps.prisma.picking_order.count({
        where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: request.material_issue_request_id, status_code: 'REGISTERED' },
      });
      if (open > 0) continue;
      const no = await deps.numbering.next('PICKING_ORDER', source.plant_id, localDate(new Date(), source.plant.timezone_code));
      await deps.prisma.$transaction((tx: Prisma.TransactionClient) => deps.repicker.repick(tx, request.material_issue_request_id, no, appUserId));
    } catch (error) {
      logger.warn(`피킹 다시 내기 실패(요청 ${request.material_issue_request_id}) — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
