import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { type WriteTransaction, assertWorkerNoPresent } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PICKING_SPLIT_SOURCE } from '../../core/lot';
// ⛔ `index.ts` 가 재수출하지 않는다 — 코어는 PR ① 로 닫혔고 이 PR 은 코어 파일을 안 고친다.
import { lockBalancesInOrder, withoutEmptyBalances, withoutInTransit } from '../../core/inventory-posting/balance-lock';
import { PrismaService } from '../../prisma/prisma.service';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { lockMaterialPick } from '../../core/material-issue/picking-lock';
import { PickingQueryService } from './picking-query.service';
import { stateLocked } from './whole-lot/whole-lot-order';
import { PickingLineView } from './picking-view';
import type { RenumberedCarts } from './picking-cart';
import { pickIntoBags } from './picking-split';
import { pickShortage } from './pick-shortage';

/** 계약 `PickingLinePick` — required 3 · 선택 `lotId`. */
export interface PickingLinePick {
  pickedQty: number;
  expectedPickedQty?: number;
  lotId?: number | null;
  businessDate: string;
  occurredAt: string;
}

export type PickContext = {
  /** ⚠ 저장하지 않는다 — 담을 칸이 두 표에 없다(§6-7). */
  workerNo?: string;
  /** **선택**이다 — 없으면 대조하지 않는다(계약 `IfMatchVersionOptional`). */
  version?: number;
} & ({ actor: LogisticsWriteActor; appUserId?: never } | { appUserId: number; actor?: never });

/** ①의 `FOR UPDATE` 가 내리는 것 — 라인 축 + 지시의 창고(잔액 차원의 조직 3칸이 거기서 난다). */
export interface LineRow {
  picking_line_id: bigint;
  picking_order_id: bigint;
  material_issue_request_line_id: bigint | null;
  picking_order_no: string;
  line_no: number;
  uom_id: bigint;
  item_id: bigint;
  lot_id: bigint;
  location_id: bigint;
  planned_qty: Prisma.Decimal;
  picked_qty: Prisma.Decimal;
  inventory_reservation_id: bigint | null;
  version_no: number;
  warehouse_id: bigint;
  order_status_code: string;
}

/** 등록만 된 출고는 라인을 안 잠근다 — 전기 전에 `picking_line_id` 가 이미 저장된다(R-14). */
const REGISTERED = 'REGISTERED';

/** 소포장으로 나누면 조각마다 LOT·계보·원장을 쓴다 — 출고와 같은 제한 시간을 준다. */
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

/**
 * 라인 피킹 — `picked_qty` 를 **대체**하고 그 차이만큼 잔액의 `picked` 를 옮긴다(I-8.md §6).
 * ⛔ 라인 `status_code` 를 안 옮긴다 — 계약 `x-no-code-key` 가 「코드 그룹을 세우지 않는다 —
 * 라인 진행은 `plannedQty ↔ pickedQty` 가 담는다」라 적었다(§6-6).
 * ⛔ **헤더 상태도 여기서 안 옮긴다.** 닫는 것은 출고 전기이고, 그것도 «전 라인 전량»이
 * 나갔을 때만이다(P-14 · `issue-followup.ts`) — 부분 출고에서 닫으면 나머지를 집으러
 * 돌아올 길이 사라진다(`M-01-08` 목록이 `statusCode=REGISTERED` 로 거른다).
 * ⛔ 예약을 «걸지» 않는다 — 거는 오퍼레이션이 계약에 0건이다(문의 045).
 */
@Injectable()
export class PickingPickService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly queries: PickingQueryService,
  ) {}

  async pick(
    pickingOrderId: number,
    pickingLineId: number,
    body: PickingLinePick,
    context: PickContext,
    transact: WriteTransaction<PickingLineView> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<PickingLineView> {
    assertWorkerNoPresent(context.workerNo);
    assertMoments(body);

    return transact(async (tx) => {
      let resultLineId = pickingLineId;
      await lockMaterialPick(tx, pickingOrderId);
      // 출고와 같은 라인 잠금으로 누적 수량과 LOT 변경을 보호한다.
      const [line] = await tx.$queryRaw<(LineRow & { whole_lot: boolean; item_level: boolean })[]>`
        SELECT l.picking_line_id, l.picking_order_id, l.material_issue_request_line_id, o.picking_order_no, l.line_no, l.uom_id, l.item_id, l.lot_id, l.location_id, l.planned_qty,
               l.picked_qty, l.inventory_reservation_id, l.version_no, o.warehouse_id, o.status_code AS order_status_code,
               o.whole_lot, o.item_level
          FROM logistics.picking_line l
          JOIN logistics.picking_order o ON o.picking_order_id = l.picking_order_id
         WHERE l.picking_line_id = ${pickingLineId}
           AND l.picking_order_id = ${pickingOrderId}
           FOR UPDATE OF l`;
      // 두 id 가 안 맞아도 404 다 — 남의 지시의 라인을 열지 않는다(§6-1 ①).
      if (line === undefined) throw new NotFoundException('없는 피킹 라인입니다.');
      // 통째 지시서는 LOT 스캔(`:pick-lot`)으로만 집는다(피처 021 D-2).
      if (line.whole_lot) throw stateLocked('생산 창고 W/O 출고 지시서는 LOT 스캔으로 집으세요.');
      // 품목 단위 지시서는 `:pick-item` 이 남은 수량을 센다 — 줄 단위로 집으면 그 셈을 건너뛴다.
      if (line.item_level) throw stateLocked('품목 단위 피킹 지시는 자재 LOT 을 스캔해서 집으세요.');
      // ② 업무 검사보다 «먼저» 본다(`document-cancel.service.ts:75-78` 선례).
      if (context.version !== undefined && line.version_no !== context.version) assertUpdated(0);

      if (line.order_status_code !== REGISTERED) {
        throw one(field('pickedQty', ERROR_CODE.STATE_LOCKED, '완료되거나 취소된 피킹 지시는 변경할 수 없습니다.'));
      }
      if (body.expectedPickedQty !== undefined && !line.picked_qty.equals(body.expectedPickedQty)) {
        assertUpdated(0);
      }
      let pickedQty = new Prisma.Decimal(body.pickedQty);
      // 부분 출고 뒤에는 나머지를 더 집을 수 있다. 이미 나간 수량은 감액 정정하지 않는다.
      if (pickedQty.lte(line.picked_qty)) await assertNotIssued(tx, pickingLineId);
      if (pickedQty.lt(line.picked_qty)) await assertNoBags(tx, line.picking_line_id);
      assertQty(pickedQty, line);
      const target = body.lotId == null || BigInt(body.lotId) === line.lot_id
        ? line : await substituteLot(tx, line, BigInt(body.lotId), pickedQty, context.actor?.appUserId ?? context.appUserId);
      if (target.picking_line_id !== line.picking_line_id) pickedQty = pickedQty.minus(line.picked_qty);
      resultLineId = Number(target.picking_line_id);
      await assertPickable(tx, target.lot_id);

      // ⑥ 대체 규약의 «차이»만 옮긴다(§6-4).
      const delta = pickedQty.minus(target.picked_qty);
      if (!delta.isZero()) await this.move(tx, target, delta, body, context.actor?.appUserId ?? context.appUserId);

      await tx.picking_line.update({
        where: { picking_line_id: target.picking_line_id },
        data: {
          picked_qty: pickedQty,
          lot_id: target.lot_id,
          location_id: target.location_id,
          version_no: { increment: 1 },
          updated_by: context.actor?.appUserId == null && context.appUserId == null
            ? null : BigInt(context.actor?.appUserId ?? context.appUserId as number),
          updated_at: new Date(),
        },
      });
      if (context.actor?.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
        actor: context.actor.terminalAudit, targetTypeCode: 'PICKING_LINE',
        targetId: target.picking_line_id, eventTypeCode: 'PICK',
      });

      // ⑧ ④a 의 상세 되읽기를 그대로 쓴다 — `pickSequenceRank` 가 «지시 안»의 다른 라인을
      //    봐야 나오는 파생이라 라인 하나만 읽어서는 못 짓는다.
      const detail = await this.queries.get(pickingOrderId, tx);
      return detail.lines.find((row) => row.pickingLineId === resultLineId) as PickingLineView;
    }, TRANSACTION_OPTIONS);
  }

  /**
   * 차원 = 지시의 창고 + 라인의 위치·품목·LOT. 품질·재고·소유 3칸은 계약이 안 실어 잠근
   * 행에서 되읽는다 — 2행이면 어느 것을 낼지 정할 수 없다(문의 031 과 같은 자리).
   */
  async move(
    tx: Prisma.TransactionClient, line: Omit<LineRow, 'planned_qty' | 'picked_qty' | 'version_no' | 'order_status_code'>, delta: Prisma.Decimal,
    body: Pick<PickingLinePick, 'businessDate' | 'occurredAt'>, appUserId?: number, renumbered: RenumberedCarts = new Map(),
  ): Promise<void> {
    const warehouse = await tx.warehouse.findUniqueOrThrow({
      where: { warehouse_id: line.warehouse_id },
      select: { business_unit_id: true, plant_id: true, plant: { select: { legal_entity_id: true } } },
    });
    const [row, ...rest] = withoutEmptyBalances(withoutInTransit(await lockBalancesInOrder(tx, [
      {
        legalEntityId: warehouse.plant.legal_entity_id,
        businessUnitId: warehouse.business_unit_id,
        plantId: warehouse.plant_id,
        warehouseId: line.warehouse_id,
        locationId: line.location_id,
        itemId: line.item_id,
        lotKey: line.lot_id,
      },
    ])));
    const path = 'pickedQty';
    const shortage = () => pickShortage(tx, {
      pickingLineId: line.picking_line_id, warehouseId: line.warehouse_id, locationId: line.location_id,
      lotId: line.lot_id, uomId: line.uom_id, delta,
    });
    if (row === undefined) throw await shortage();
    // 설계 미정 — 문의 031. 출고(`issue-posting.ts:126-129`)와 «같은 문장·같은 코드»다.
    if (rest.length > 0) throw one(field(path, ERROR_CODE.INVALID, '재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.'));
    // 예약 줄은 예약분에서 집는다 — 가용으로 보지 않는다(`pickBalances`).
    if (delta.greaterThan(0) && line.inventory_reservation_id === null && (row.available_qty ?? row.on_hand_qty).lessThan(delta)) {
      throw await shortage();
    }
    const split = await pickIntoBags(tx, this.posting, {
      pickingLineId: line.picking_line_id, pickingOrderNo: line.picking_order_no, lineNo: line.line_no,
      lotId: line.lot_id, uomId: line.uom_id, delta, balance: row,
      businessDate: body.businessDate, occurredAt: new Date(body.occurredAt), appUserId,
      cartOwner: line.material_issue_request_line_id === null
        ? null : { pickingOrderId: line.picking_order_id, requestLineId: line.material_issue_request_line_id },
      renumbered,
    }, line.inventory_reservation_id !== null);
    if (split) return;
    await this.posting.pick(tx, [
      {
        dimension: {
          legalEntityId: row.legalEntityId,
          businessUnitId: row.businessUnitId,
          plantId: row.plantId,
          warehouseId: row.warehouseId,
          locationId: row.locationId,
          itemId: row.itemId,
          // ⚠ `lotKey` 는 COALESCE 0 이라 「LOT 없음」과 못 가른다 — 실제 컬럼을 쓴다(R-3).
          lotId: row.lotId,
          qualityStatusCode: row.quality_status_code,
          inventoryStatusCode: row.inventory_status_code,
          ownershipTypeCode: row.ownership_type_code,
          ownerPartnerId: row.owner_partner_id,
        },
        delta,
        // 예약을 거는 자리가 서버에 없어 오늘은 언제나 NULL 이다 — 문의 045(I-8.md §5).
        inventoryReservationId: line.inventory_reservation_id,
        field: path,
      },
    ]);
  }
}

/** 형식만 본다 — 저장할 칸이 없다(C-8 · `goods-issue-rules.ts:110-123` 과 같은 판정). */
export function assertMoments(body: Pick<PickingLinePick, 'businessDate' | 'occurredAt'>): void {
  const errors: ErrorItem[] = [];
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(body.businessDate) ||
    Number.isNaN(Date.parse(`${body.businessDate}T00:00:00Z`))
  ) {
    errors.push(field('businessDate', ERROR_CODE.INVALID, 'YYYY-MM-DD 형식의 실재하는 날짜여야 합니다.'));
  }
  if (Number.isNaN(Date.parse(body.occurredAt))) {
    errors.push(field('occurredAt', ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/**
 * ③ 이미 «출고된» 라인인가 — Δ<0(줄이는 정정)의 안전판이다. 취소된 출고는 라인 연결을 끊으므로
 * (`issue-cancel-restore.ts`) 막지 않는다.
 * ⛔ 존재만으로 막지 않는다 — 등록이 전기 «전»에 `picking_line_id` 를 저장하므로 그러면
 *    `postImmediately=false` 로 등록만 해 둔 출고가 라인을 영구히 잠근다.
 */
async function assertNotIssued(tx: Prisma.TransactionClient, pickingLineId: number): Promise<void> {
  const issued = await tx.goods_issue_line.findFirst({
    where: { picking_line_id: pickingLineId, goods_issue: { status_code: { not: REGISTERED } } },
    select: { goods_issue_line_id: true },
  });
  if (issued !== null) throw one(field('pickedQty', ERROR_CODE.STATE_LOCKED, '이미 출고된 라인은 다시 피킹할 수 없습니다.'));
}

/** 소포장을 나눈 줄은 수량으로 줄이지 않는다 — 어느 소포장을 없앨지 골라야 한다(`:unpick-lots` · 사용자 결정 2026-12-21). */
async function assertNoBags(tx: Prisma.TransactionClient, pickingLineId: bigint): Promise<void> {
  const bag = await tx.lot.findFirst({
    where: {
      source_type_code: PICKING_SPLIT_SOURCE, source_id: pickingLineId,
      OR: [{ lifecycle_status_code: null }, { lifecycle_status_code: { not: 'VOIDED' } }],
    },
    select: { lot_id: true },
  });
  if (bag !== null) throw one(field('pickedQty', ERROR_CODE.INVALID, '피킹할 때 나눈 자재는 수량을 줄일 수 없습니다. 나눈 LOT 을 골라 빼세요.'));
}

/** 누적 피킹 수량은 0 초과, 계획 수량 이하다. */
function assertQty(pickedQty: Prisma.Decimal, line: LineRow): void {
  if (!pickedQty.greaterThan(0)) {
    // ⚠ 0 으로 «지울» 수는 없다 — `:unpick` 이 계약에 없다(알려둘 것 ⓜ).
    throw one(field('pickedQty', ERROR_CODE.RANGE, '0 보다 커야 합니다.'));
  }
  if (pickedQty.greaterThan(line.planned_qty)) {
    throw one(field('pickedQty', ERROR_CODE.RANGE, '계획 수량 이하여야 합니다.'));
  }
}

/**
 * ⑤ 차단 판정 **둘** — 축이 다르다(§6-5). ⓐ 미해제 `trace.lot_hold`(계약 `PickingLinePick`
 * ⌜보류 중인 LOT 이면 400 으로 막는다⌝) ⓑ `judgment_type_control.blocks_picking`(통제표가
 * 오늘 0행이라 안 막는다).
 * 집은 뒤 걸린 보류는 출고 전기의 `assertLotNotBlocked` 가 다시 막는다.
 * ⚠ 계약 `PickingLine.held` 는 ⓐ 파생뿐이라 ⓑ 만 참인 라인은 화면이 활성으로 그린다(R-17 · ⓝ).
 */
async function assertPickable(tx: Prisma.TransactionClient, lotId: bigint): Promise<void> {
  const hold = await tx.lot_hold.findFirst({
    where: { lot_id: lotId, released_at: null },
    select: { lot_hold_id: true },
  });
  if (hold !== null) throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '보류 중인 LOT 은 피킹할 수 없습니다.'));
  const lot = await tx.lot.findUniqueOrThrow({
    where: { lot_id: lotId },
    select: { status_code: true },
  });
  const blocked = await tx.judgment_type_control.findFirst({
    where: { blocks_picking: true, lot_status_code: lot.status_code },
    select: { code_value_id: true },
  });
  if (blocked !== null) throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '피킹이 막힌 LOT 입니다.'));
}

/** 기존에 집은 LOT은 보존하고, 아직 집지 않은 계획분만 스캔한 LOT으로 바꾼다. */
async function substituteLot(
  tx: Prisma.TransactionClient, line: LineRow, lotId: bigint, pickedQty: Prisma.Decimal, actorId?: number,
): Promise<LineRow> {
  const lot = await tx.lot.findUnique({ where: { lot_id: lotId }, select: { item_id: true, uom_id: true } });
  if (lot === null || lot.item_id !== line.item_id) {
    throw one(field('lotId', ERROR_CODE.INVALID, '피킹 품목과 같은 품목의 LOT을 스캔하세요.'));
  }
  if (!pickedQty.gt(line.picked_qty)) {
    throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '다른 LOT은 추가 피킹 수량이 있을 때만 집을 수 있습니다.'));
  }
  if (line.inventory_reservation_id !== null) {
    throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '예약된 LOT은 변경할 수 없습니다.'));
  }
  // 등록만 된 출고도 기존 LOT·위치를 들고 있으므로 참조가 생긴 줄은 교체하지 않는다.
  const linked = await tx.goods_issue_line.findFirst({ where: { picking_line_id: line.picking_line_id }, select: { goods_issue_line_id: true } });
  if (line.picked_qty.isZero() && linked !== null) {
    throw one(field('lotId', ERROR_CODE.STATE_LOCKED, '출고에 연결된 미피킹 라인은 LOT을 변경할 수 없습니다.'));
  }
  const source = await tx.picking_line.findUniqueOrThrow({ where: { picking_line_id: line.picking_line_id } });
  if (lot.uom_id !== source.uom_id) throw one(field('lotId', ERROR_CODE.INVALID, '피킹 단위가 다른 LOT입니다.'));
  const held = await tx.inventory_balance.findMany({
    where: { warehouse_id: line.warehouse_id, item_id: line.item_id, lot_id: lotId, on_hand_qty: { gt: 0 } },
    select: { location_id: true, inventory_status_code: true },
  });
  // 오는 중(이동 중) 행은 아직 받지 않아 집을 수 없다 — 도착 예정 위치로 잡히면 집을 때 엉뚱한 부족 문구가 난다.
  const arrived = held.filter((row) => row.inventory_status_code !== 'IN_TRANSIT');
  if (held.length > 0 && arrived.length === 0) throw one(field('lotId', ERROR_CODE.INVALID, '아직 이동 중인 LOT 입니다. 받은 뒤에 집으세요.'));
  const balances = [...new Map(arrived.map((row) => [String(row.location_id), row])).values()];
  const locationId = balances.find((row) => row.location_id === line.location_id)?.location_id
    ?? (balances.length === 1 ? balances[0].location_id : undefined);
  if (locationId === undefined) throw one(field('lotId', ERROR_CODE.INVALID,
    balances.length === 0 ? '이 창고에 스캔한 LOT의 재고가 없습니다.' : 'LOT의 재고 위치가 여러 곳이라 위치를 정할 수 없습니다.'));
  if (line.picked_qty.isZero()) return { ...line, lot_id: lotId, location_id: locationId };

  const last = await tx.picking_line.aggregate({ where: { picking_order_id: source.picking_order_id }, _max: { line_no: true } });
  const remaining = line.planned_qty.minus(line.picked_qty);
  await tx.picking_line.update({ where: { picking_line_id: line.picking_line_id },
    data: { planned_qty: line.picked_qty, version_no: { increment: 1 }, updated_by: actorId == null ? null : BigInt(actorId), updated_at: new Date() } });
  const created = await tx.picking_line.create({ data: {
    picking_order_id: source.picking_order_id, line_no: (last._max.line_no ?? 0) + 1,
    item_id: line.item_id, lot_id: lotId, location_id: locationId, planned_qty: remaining,
    picked_qty: 0, uom_id: source.uom_id, status_code: source.status_code,
    material_issue_request_line_id: source.material_issue_request_line_id, recommended: false,
    created_by: actorId == null ? null : BigInt(actorId),
  } });
  return { ...line, picking_line_id: created.picking_line_id, line_no: created.line_no, lot_id: lotId, location_id: locationId,
    planned_qty: remaining, picked_qty: new Prisma.Decimal(0) };
}
