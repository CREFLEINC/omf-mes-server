import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertWorkerNoPresent } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PICKING_SPLIT_SOURCE } from '../../core/lot';
// ⛔ `index.ts` 가 재수출하지 않는다 — 합침은 이 동작 하나만 쓴다.
import { mergeSplitLotWithin } from '../../core/lot/lot-merge';
import { ISSUED_OUT } from '../../core/material-issue/issued-out';
import { PickedLine, releasePickedLines } from '../../core/material-issue/whole-lot-picks';
import { PrismaService } from '../../prisma/prisma.service';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';
import { unloadCarts } from './picking-cart';
import { assertMoments, PickContext } from './picking-pick.service';
import { PickingQueryService } from './picking-query.service';
import { PickingLineView } from './picking-view';
import { isWholeLotOrder, stateLocked } from './whole-lot/whole-lot-order';

/** 계약 `PickingLineLotUnpick`. */
export interface PickingLineLotUnpick {
  lotIds: number[];
  businessDate: string;
  occurredAt: string;
}

interface LineRow {
  picking_line_id: bigint;
  line_no: number;
  item_id: bigint;
  lot_id: bigint;
  location_id: bigint;
  picked_qty: Prisma.Decimal;
  version_no: number;
  warehouse_id: bigint;
  picking_order_no: string;
  order_status_code: string;
}

/** 뺄 것 — 봉지는 집힘을 풀고 원래 LOT 으로 합치고, 라인 LOT 은 집힘만 푼다. */
interface UnpickPlan {
  bags: { lotId: bigint; qty: Prisma.Decimal }[];
  boxQty: Prisma.Decimal | null;
}

const REGISTERED = 'REGISTERED';
const PICKING_LINE = 'PICKING_LINE';
const VOIDED = 'VOIDED';
const ZERO = new Prisma.Decimal(0);

/**
 * 피킹 소포장 빼기(사용자 결정 2026-12-21 · 클라이언트 요청 R2) — 실물이 모자라거나 LOT·수를 잘못 집은 것을 출고 전에
 * 바로잡는다. 요청 수량보다 더 집을 수는 없어서(`:pick` 의 계획 수량 상한) 「너무 많이 집은 것 덜기」가 아니다.
 * 소포장은 원래 LOT 으로 합치고 폐번하고(`mergeSplitLotWithin`), 나누지 않고 집은 라인 LOT 은 안 나간 양의 집힘만 푼다.
 * 라인 `picked_qty` 는 뺀 양만큼 준다(0 이 될 수 있다).
 */
@Injectable()
export class PickingUnpickLotsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly queries: PickingQueryService,
  ) {}

  async unpickLots(
    pickingOrderId: number, pickingLineId: number, body: PickingLineLotUnpick, context: PickContext,
  ): Promise<PickingLineView> {
    assertWorkerNoPresent(context.workerNo);
    assertMoments(body);
    const actorId = context.actor?.appUserId ?? context.appUserId;
    await this.prisma.$transaction(async (tx) => {
      await lockMaterialPick(tx, pickingOrderId);
      // 출고와 같은 라인 잠금 — 출고 잔량 검사(`assertPickingRemainder`)와 줄을 맞춘다.
      const [line] = await tx.$queryRaw<LineRow[]>`
        SELECT l.picking_line_id, l.line_no, l.item_id, l.lot_id, l.location_id, l.picked_qty, l.version_no,
               o.warehouse_id, o.picking_order_no, o.status_code AS order_status_code
          FROM logistics.picking_line l
          JOIN logistics.picking_order o ON o.picking_order_id = l.picking_order_id
         WHERE l.picking_line_id = ${pickingLineId} AND l.picking_order_id = ${pickingOrderId}
           FOR UPDATE OF l`;
      if (line === undefined) throw new NotFoundException('없는 피킹 라인입니다.');
      if (await isWholeLotOrder(tx, BigInt(pickingOrderId))) throw stateLocked('생산 창고 W/O 출고 지시서는 집기 취소로 빼세요.');
      if (context.version !== undefined && line.version_no !== context.version) assertUpdated(0);
      if (line.order_status_code !== REGISTERED) throw stateLocked('완료되거나 취소된 피킹 지시는 변경할 수 없습니다.');

      const plan = await unpickPlan(tx, line, body.lotIds.map(BigInt));
      const at = { picking_line_id: line.picking_line_id, item_id: line.item_id, location_id: line.location_id, warehouse_id: line.warehouse_id };
      const releases: PickedLine[] = plan.bags.map((bag) => ({ ...at, lot_id: bag.lotId, picked_qty: bag.qty }));
      if (plan.boxQty !== null) releases.push({ ...at, lot_id: line.lot_id, picked_qty: plan.boxQty });
      await releasePickedLines(tx, releases);
      await unloadCarts(tx, line.picking_line_id, releases.map((row) => row.lot_id), actorId == null ? null : BigInt(actorId));
      const bagIds = plan.bags.map((bag) => bag.lotId);
      if (bagIds.length > 0) {
        await mergeSplitLotWithin(tx, this.posting, {
          childLotIds: bagIds,
          businessDate: body.businessDate,
          occurredAt: new Date(body.occurredAt),
          sourceDocumentTypeCode: PICKING_LINE,
          sourceDocumentId: line.picking_line_id,
          // 봉지는 한 번만 합쳐진다(폐번) — 이번에 합치는 봉지 중 가장 작은 LOT id 로 업무일 안에서 유일하다.
          transactionNo: `${line.picking_order_no}-L${String(line.line_no)}-M${String(bagIds.reduce((min, id) => (id < min ? id : min)))}`,
          ...(actorId == null ? {} : { createdBy: actorId }),
        });
      }
      await tx.picking_line.update({
        where: { picking_line_id: line.picking_line_id },
        data: { updated_by: actorId == null ? null : BigInt(actorId), updated_at: new Date() },
      });
      if (context.actor?.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
        actor: context.actor.terminalAudit, targetTypeCode: 'PICKING_LINE', targetId: line.picking_line_id, eventTypeCode: 'UNPICK_LOTS',
      });
    });
    const detail = await this.queries.get(pickingOrderId, undefined, undefined, [pickingLineId]);
    return detail.lines.find((row) => row.pickingLineId === pickingLineId) as PickingLineView;
  }
}

/**
 * 고른 LOT 마다 뺄 양 — 피킹 상세의 `pickedLots` 와 같은 셈이다(`picking-picked-lots.ts`).
 * 라인 LOT 몫 = 집은 양 − 봉지 합, 그중 안 나간 양만 푼다. 출고 확정 전(등록만 된) 출고에 든 LOT 은 그 출고가 집힘을 쓴다.
 */
async function unpickPlan(tx: Prisma.TransactionClient, line: LineRow, lotIds: readonly bigint[]): Promise<UnpickPlan> {
  const [bags, issued, registered] = await Promise.all([
    tx.lot.findMany({
      where: {
        source_type_code: PICKING_SPLIT_SOURCE, source_id: line.picking_line_id,
        OR: [{ lifecycle_status_code: null }, { lifecycle_status_code: { not: VOIDED } }],
      },
      select: { lot_id: true, initial_qty: true },
    }),
    tx.goods_issue_line.groupBy({ by: ['lot_id'], where: { picking_line_id: line.picking_line_id, ...ISSUED_OUT }, _sum: { issue_qty: true } }),
    tx.goods_issue_line.findMany({
      where: { picking_line_id: line.picking_line_id, lot_id: { in: [...lotIds] }, goods_issue: { status_code: REGISTERED } },
      select: { lot_id: true },
    }),
  ]);
  const issuedOf = new Map(issued.map((row) => [row.lot_id as bigint, row._sum.issue_qty ?? ZERO]));
  const bagQty = new Map(bags.map((bag) => [bag.lot_id, bag.initial_qty]));
  const sum = (values: Iterable<Prisma.Decimal>): Prisma.Decimal => [...values].reduce((total, value) => total.plus(value), ZERO);
  const boxQty = line.picked_qty.minus(sum(bagQty.values()));
  const boxIssued = sum(issuedOf.values()).minus(sum(bags.map((bag) => issuedOf.get(bag.lot_id) ?? ZERO)));
  const inRegistered = new Set(registered.map((row) => row.lot_id));

  const plan: UnpickPlan = { bags: [], boxQty: null };
  const invalid: ErrorItem[] = [];
  let issuedOut = false;
  for (const [index, lotId] of lotIds.entries()) {
    const bag = bagQty.get(lotId);
    const isBox = bag === undefined && lotId === line.lot_id && boxQty.greaterThan(0);
    if (bag === undefined && !isBox) {
      invalid.push(field(`lotIds[${index}]`, ERROR_CODE.INVALID, '이 줄에서 집은 자재가 아닙니다. 라벨을 다시 확인하세요.'));
      continue;
    }
    const left = bag === undefined ? boxQty.minus(boxIssued) : (issuedOf.get(lotId) ?? ZERO).greaterThan(0) ? ZERO : bag;
    if (!left.greaterThan(0)) issuedOut = true;
    else if (bag === undefined) plan.boxQty = left;
    else plan.bags.push({ lotId, qty: bag });
  }
  if (invalid.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, invalid);
  if (issuedOut) throw stateLocked('이미 출고한 자재는 뺄 수 없습니다.');
  if (inRegistered.size > 0) throw stateLocked('확정 전 출고에 들어 있는 자재는 뺄 수 없습니다. 그 출고에서 먼저 지우세요.');
  return plan;
}
