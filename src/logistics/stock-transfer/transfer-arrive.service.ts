import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { type WriteTransaction, assertWorkerNoExists } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { DocumentStateService } from '../../core/document-state';
import { moveLotsToPlantWithin } from '../../core/lot';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PrismaService } from '../../prisma/prisma.service';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { linkAwaitingReturnTransfers } from './interplant-replacement';
import { assertInterPlantArrive, transferPlants } from './interplant-transfer';
import { StockTransferDetail, TRANSFER_PLANTS, stockTransferLineView, stockTransferView } from './stock-transfer-view';
import { ReturnedDefectService } from './returned-defect';
import { ArrivalInspectionPlan, ArrivalInspectionView, TransferArrivalIqcService } from './transfer-arrival-iqc';
import { TransferArriveOrigin, postTransferArrive } from './transfer-posting';

/**
 * 재고 이동 «도착 확정» — 반출과 **다른 트랜잭션**이다(사이에 작업자가 물건을 들고 이동하는
 * 시간이 있다). 이 호출이 원장 2단째를 세운다.
 *
 * ⭐ **한 번만 받는다.** 둘째 `:arrive` 는 400 `STATE_LOCKED` 다 — 되풀이를 요구하는 계약 문장이
 * 0건이고, 허용하면 「도착 회차」와 「회차별 원장 번호·멱등키」라는 새 개념 둘이 생긴다.
 * 부분 도착의 잔여는 `IN_TRANSIT` 차원에 남고 **재고 조정으로 턴다**(결정 — 통보 124).
 */

const STATE_COLUMN = 'logistics.stock_transfer.status_code';

export interface StockTransferArriveLine {
  stockTransferLineId: number; receivedQty: number;
  /** 스캔한 도착 위치가 계획과 다를 때. */
  toLocationId?: number | null;
}

export interface StockTransferArrive {
  businessDate: string; occurredAt: string; lines: StockTransferArriveLine[];
}

export type ArriveContext = {
  workerNo?: string;
  /** **선택**이다 — 없으면 대조하지 않는다(계약 `IfMatchVersionOptional` · C-9). */
  version?: number;
} & ({ actor: LogisticsWriteActor; appUserId?: never } | { appUserId: number; actor?: never });

interface LockedTransfer {
  stock_transfer_id: bigint; stock_transfer_no: string; from_warehouse_id: bigint; to_warehouse_id: bigint;
  status_code: string; received_at: Date | null; version_no: number;
  erp_move_daily: boolean;
  /** 공장간 반송이면 그 반품 처분 — 아니면 비어 있다(`ck_stock_transfer_interplant_return`). */
  return_decision_id: bigint | null;
}

/** 전표 라인 + 반출이 남긴 원장 라인의 도착 끝점(`issue_transaction_line_id` 로 되읽는다). */
interface ArriveRow {
  stock_transfer_line_id: bigint; line_no: number; item_id: bigint; lot_id: bigint;
  shipped_qty: Prisma.Decimal; uom_id: bigint; from_location_id: bigint; to_location_id: bigint;
  to_warehouse_id: bigint | null; ledger_to_location_id: bigint | null;
  to_quality_status_code: string | null; to_inventory_status_code: string | null;
  from_inventory_status_code: string | null; ownership_type_code: string | null;
  owner_partner_id: bigint | null;
}

@Injectable()
export class TransferArriveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly documentState: DocumentStateService,
    private readonly arrivalIqc: TransferArrivalIqcService,
    private readonly returnedDefect: ReturnedDefectService,
  ) {}

  async arrive(
    stockTransferId: number, body: StockTransferArrive, context: ArriveContext, transact: WriteTransaction<StockTransferDetail>,
  ): Promise<StockTransferDetail> {
    // 관리웹(계정 세션)은 사번이 없다 — 행위자는 계정이다. 사번을 실었으면 단말과 같이 실재를 본다.
    const bySession = (context.actor?.appUserId ?? context.appUserId) !== undefined;
    if (!bySession || context.workerNo !== undefined) await assertWorkerNoExists(this.prisma, context.workerNo);
    if (body.lines.length === 0) {
      throw one(field('lines', ERROR_CODE.LINE_REQUIRED, '도착 라인이 1건 이상이어야 합니다.'));
    }
    // 도착 검사 의뢰 번호는 트랜잭션 «밖»에서 받는다(P-41). 같은 공장 이동이면 빈 목록이다.
    const inspections = await this.arrivalIqc.plan(stockTransferId, body);
    // 반송의 도착이면 보낸 공장에 세울 「돌아온 불량」 부적합의 번호도 같이 받는다.
    const returnedNo = await this.returnedDefect.plan(stockTransferId, body.businessDate);
    return transact((tx) => this.commit(tx, stockTransferId, body, context, inspections, returnedNo));
  }

  /**
   * 업무 거부를 전기 «앞»에서 끝낸다 — 400 이면 원장도 상태도 안 움직인다. 잠금 순서는 전표
   * 한 행 → `post()` 안의 잔액 행(코어가 id 오름차순)이라 교착 창이 없다.
   */
  private async commit(
    tx: Prisma.TransactionClient, stockTransferId: number, body: StockTransferArrive,
    context: ArriveContext, inspections: ArrivalInspectionPlan[], returnedNo: string | undefined,
  ): Promise<StockTransferDetail> {
    const locked = await lockTransfer(tx, stockTransferId);
    // 버전 비교보다 먼저다 — 오프라인으로 쌓인 도착이 취소 뒤에 와도 「다시 읽으세요」가 아니라 까닭을 듣는다.
    if (locked.status_code === 'CANCELLED') {
      throw one(field('stockTransferId', ERROR_CODE.STATE_LOCKED, '보낸 창고가 취소한 이동입니다. 받을 수 없습니다.'));
    }
    if (context.version !== undefined && locked.version_no !== context.version) {
      throw new ConflictException('user', '다른 사용자가 먼저 저장했습니다. 다시 불러온 뒤 저장하세요.');
    }
    // ⭐ 재도착을 막는 그물은 이것 «하나»다 — 결정적 멱등키는 `(키, 영업일)` 이라 다른 영업일을
    //    실으면 안 걸린다(결정 — 통보 124).
    if (locked.received_at !== null) {
      throw one(field('stockTransferId', ERROR_CODE.STATE_LOCKED, '이미 도착 확정한 이동입니다.'));
    }

    const rows = await arriveRows(tx, locked.stock_transfer_id);
    const known = new Map(rows.map((row) => [Number(row.stock_transfer_line_id), row]));
    await assertLines(tx, body.lines, known, locked.to_warehouse_id);
    const actorUserId = context.actor?.appUserId ?? context.appUserId;
    const ends = await transferPlants(tx, locked.from_warehouse_id, locked.to_warehouse_id);
    if (ends.interPlant) {
      assertInterPlantArrive(body.lines.map((item) => ({
        receivedQty: item.receivedQty, shippedQty: (known.get(item.stockTransferLineId) as ArriveRow).shipped_qty,
      })));
      // ⭐ 받은 LOT 은 이 순간 받는 공장 소속이 된다. 잔액보다 «먼저» 잠근다(저장소 규칙 LOT → 잔액).
      await moveLotsToPlantWithin(tx, {
        lotIds: body.lines.filter((item) => item.receivedQty !== 0).map((item) => (known.get(item.stockTransferLineId) as ArriveRow).lot_id),
        toPlantId: ends.toPlantId, updatedBy: actorUserId === undefined ? null : BigInt(actorUserId),
      });
    }

    // `receivedQty = 0` 인 라인은 원장 라인을 안 만든다(`qty > 0` CHECK) — 수량만 적는다.
    const moving = body.lines.filter((item) => item.receivedQty !== 0);
    const ledgerLineIds = moving.length === 0 ? [] : await postTransferArrive(
      tx, this.posting,
      {
        stockTransferId: locked.stock_transfer_id, stockTransferNo: locked.stock_transfer_no,
        toWarehouseId: locked.to_warehouse_id, businessDate: body.businessDate,
        occurredAt: new Date(body.occurredAt), erpMoveDaily: locked.erp_move_daily,
        interPlantReturn: locked.return_decision_id !== null,
        lines: moving.map((item) => {
          const row = known.get(item.stockTransferLineId) as ArriveRow;
          return {
            // 오류 자리는 «본문» 번호로 가리킨다 — 0 수량 라인을 걸러 자리가 어긋난다.
            lineIndex: body.lines.indexOf(item),
            itemId: row.item_id, lotId: row.lot_id, uomId: row.uom_id,
            qty: new Prisma.Decimal(item.receivedQty),
            origin: originOf(row, locked.stock_transfer_no),
            toLocationId: BigInt(item.toLocationId ?? Number(row.to_location_id)),
          };
        }),
      },
      actorUserId,
    );

    // ⭐ 다른 공장에서 온 자재는 받는 공장이 다시 수입검사한다 — 검사가 필요한 품목의 LOT 은 재고가 들어온 채로 검사 대기로 묶인다.
    //    LOT 은 위에서 공장을 옮기며 이미 잠갔다(잔액 뒤에 새로 잡는 잠금이 없다).
    //    반송은 다시 검사하지 않는다 — 불합격 판정이 끝난 자재가 불량 재고로 돌아온 것이다(`plan` 도 빈 목록을 준다).
    let inspectionRequests: ArrivalInspectionView[] | undefined;
    if (ends.interPlant && locked.return_decision_id === null) {
      const fromPlant = await tx.plant.findUniqueOrThrow({ where: { plant_id: ends.fromPlantId }, select: { plant_name: true } });
      inspectionRequests = await this.arrivalIqc.openWithin(tx, {
        plans: inspections, stockTransferId: locked.stock_transfer_id, stockTransferNo: locked.stock_transfer_no,
        toPlantId: ends.toPlantId, fromPlantName: fromPlant.plant_name, at: new Date(body.occurredAt),
        actor: context.actor ?? { appUserId: context.appUserId as number },
        arrived: moving.map((item) => {
          const row = known.get(item.stockTransferLineId) as ArriveRow;
          return { itemId: row.item_id, lotId: row.lot_id, uomId: row.uom_id, qty: new Prisma.Decimal(item.receivedQty) };
        }),
      });
    }

    // ⭐ 돌아온 자재는 보낸 공장의 품질 담당이 처분한다 — 받은 LOT 을 담은 판정 대기 부적합을 세운다.
    if (locked.return_decision_id !== null && moving.length > 0) {
      // 번호는 트랜잭션 밖에서 받았다. 그 사이 전표가 바뀔 수 없다 — 반송 여부는 만들 때 정해진다.
      if (returnedNo === undefined) throw new Error(`반송 도착인데 부적합 번호가 없다: ${locked.stock_transfer_no}`);
      await this.returnedDefect.openWithin(tx, {
        nonconformanceNo: returnedNo, stockTransferId: locked.stock_transfer_id, returnDecisionId: locked.return_decision_id,
        at: new Date(body.occurredAt), actor: context.actor ?? { appUserId: context.appUserId as number },
        lots: moving.map((item) => {
          const row = known.get(item.stockTransferLineId) as ArriveRow;
          return { lotId: row.lot_id, qty: new Prisma.Decimal(item.receivedQty), uomId: row.uom_id };
        }),
      });
    }

    let posted = 0;
    for (const item of body.lines) {
      await tx.stock_transfer_line.update({
        where: { stock_transfer_line_id: BigInt(item.stockTransferLineId) },
        data: {
          received_qty: item.receivedQty,
          ...(item.toLocationId == null ? {} : { to_location_id: item.toLocationId }),
          // 전기한 라인만 «자리»로 짝짓는다 — 0 수량 라인은 원장 라인이 없어 널로 둔다.
          ...(item.receivedQty === 0 ? {} : { receipt_transaction_line_id: ledgerLineIds[posted] }),
        },
      });
      if (item.receivedQty !== 0) posted += 1;
    }
    // ⭐ 교환 · 재작업으로 반송했던 것이 다시 왔으면 「지난번 반송의 교환품」으로 표시한다 — 줄의 받은 수량으로 센다.
    if (ends.interPlant && locked.return_decision_id === null) {
      await linkAwaitingReturnTransfers(
        tx, { stockTransferId: locked.stock_transfer_id, fromPlantId: ends.fromPlantId, toPlantId: ends.toPlantId },
        actorUserId === undefined ? null : BigInt(actorUserId),
      );
    }

    // ⭐ 전량 도착에서만 상태를 옮긴다 — 부분 도착은 `REGISTERED` 로 남는다(plan-api.md:752).
    //    본문에 «안» 실린 라인은 0 으로 센다(재도착이 없으니 기존 `received_qty` 도 0 이다).
    const complete = rows.every((row) =>
      new Prisma.Decimal(receivedOf(body.lines, row)).equals(row.shipped_qty));
    const statusCode = complete
      ? this.documentState.assertTransition(
          STATE_COLUMN, 'transfer-arrive', locked.status_code, HttpStatus.BAD_REQUEST).to
      : locked.status_code;

    const changed = await tx.stock_transfer.updateMany({
      where: { stock_transfer_id: locked.stock_transfer_id, version_no: locked.version_no },
      data: {
        // ⛔ 서버 시각이 아니다 — 오프라인 큐가 몇 시간 뒤에 닿는다(C-1).
        received_at: new Date(body.occurredAt), status_code: statusCode,
        updated_by: actorUserId ?? null, version_no: { increment: 1 },
      },
    });
    assertUpdated(changed.count);
    if (context.actor?.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
      actor: context.actor.terminalAudit, targetTypeCode: 'STOCK_TRANSFER',
      targetId: locked.stock_transfer_id, eventTypeCode: 'ARRIVE',
    });

    const header = await tx.stock_transfer.findUniqueOrThrow({
      where: { stock_transfer_id: locked.stock_transfer_id },
      // 반송 도착이면 방금 세운 「돌아온 불량」 부적합을, 교환품이 도착했으면 방금 붙인 표시를 응답에 싣는다.
      include: TRANSFER_PLANTS,
    });
    const lines = await tx.stock_transfer_line.findMany({
      where: { stock_transfer_id: locked.stock_transfer_id }, orderBy: { line_no: 'asc' },
    });
    // ⛔ ETag 를 안 내린다 — 계약 200 에 응답 헤더 선언이 0건이다.
    return {
      stockTransfer: stockTransferView(header, ends.interPlant), lines: lines.map(stockTransferLineView),
      ...(inspectionRequests === undefined ? {} : { inspectionRequests }),
    };
  }
}

/** ⛔ `FOR UPDATE` 를 «건다» — 읽고 판정하고 그 행을 UPDATE 한다(동시 도착 둘이 자물쇠를 지나면 안 된다). */
async function lockTransfer(
  tx: Prisma.TransactionClient, stockTransferId: number,
): Promise<LockedTransfer> {
  const [row] = await tx.$queryRaw<LockedTransfer[]>`
    SELECT stock_transfer_id, stock_transfer_no, from_warehouse_id, to_warehouse_id, status_code, received_at, version_no, erp_move_daily, return_decision_id
      FROM logistics.stock_transfer
     WHERE stock_transfer_id = ${BigInt(stockTransferId)}
       FOR UPDATE`;
  if (row === undefined) throw new NotFoundException('없는 재고 이동입니다.');
  return row;
}

function arriveRows(tx: Prisma.TransactionClient, stockTransferId: bigint): Promise<ArriveRow[]> {
  return tx.$queryRaw<ArriveRow[]>`
    SELECT l.stock_transfer_line_id, l.line_no, l.item_id, l.lot_id, l.shipped_qty, l.uom_id,
           l.from_location_id, l.to_location_id,
           il.to_warehouse_id, il.to_location_id AS ledger_to_location_id,
           il.to_quality_status_code, il.to_inventory_status_code, il.from_inventory_status_code,
           il.ownership_type_code, il.owner_partner_id
      FROM logistics.stock_transfer_line l
      LEFT JOIN inventory.inventory_transaction_line il
             ON il.inventory_transaction_line_id = l.issue_transaction_line_id
     WHERE l.stock_transfer_id = ${stockTransferId}
     ORDER BY l.line_no`;
}

/**
 * 그물 다섯 — 남의 라인(짚는 행이 없으면 남의 라인을 이 전표로 끌어온다) · 중복 · 반출량 초과 ·
 * 재정의 위치(존재·활성·도착 창고 소속) · ⭐ **재정의 위치 ≠ 출발 위치**. 마지막이 없으면 라인
 * CHECK `ck_stock_transfer_locations` 가 UPDATE 에서 깨져 500 이 샌다(`POST` 에만 있던 그물이다).
 */
async function assertLines(
  tx: Prisma.TransactionClient, items: StockTransferArriveLine[],
  known: Map<number, ArriveRow>, toWarehouseId: bigint,
): Promise<void> {
  const errors: ErrorItem[] = [];
  const seen = new Set<number>();
  for (const [index, item] of items.entries()) {
    const row = known.get(item.stockTransferLineId);
    if (row === undefined) {
      errors.push(at(index, 'stockTransferLineId', ERROR_CODE.INVALID, '이 이동 전표의 라인이 아닙니다.'));
      continue;
    }
    if (seen.has(item.stockTransferLineId)) {
      errors.push(at(index, 'stockTransferLineId', ERROR_CODE.INVALID, '같은 라인을 두 번 실었습니다.'));
    }
    seen.add(item.stockTransferLineId);
    // CHECK `ck_stock_transfer_qty` 를 앞질러 낸다 — 그냥 넘기면 500 이다.
    if (new Prisma.Decimal(item.receivedQty).greaterThan(row.shipped_qty)) {
      errors.push(at(index, 'receivedQty', ERROR_CODE.RANGE, '반출한 수량 이하만 받을 수 있습니다.'));
    }
    if (item.toLocationId == null) continue;
    const location = await tx.location.findUnique({
      where: { location_id: BigInt(item.toLocationId) },
      select: { warehouse_id: true, is_active: true },
    });
    if (location === null || !location.is_active || location.warehouse_id !== toWarehouseId) {
      errors.push(at(index, 'toLocationId', ERROR_CODE.INVALID, '이 창고의 쓸 수 있는 위치가 아닙니다.'));
    } else if (BigInt(item.toLocationId) === row.from_location_id) {
      errors.push(at(index, 'toLocationId', ERROR_CODE.INVALID, '출발 위치와 도착 위치가 같을 수 없습니다.'));
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/**
 * ⛔ 비었으면 400 이 아니라 **던진다** — 반출이 원장을 안 남겼다는 뜻이라 우리 결함이고, 400 을
 * 주면 화면이 무한 재시도를 돈다(적치 `originOf` 와 같은 등급).
 */
function originOf(row: ArriveRow, transferNo: string): TransferArriveOrigin {
  const { to_warehouse_id: wh, ledger_to_location_id: loc, to_quality_status_code: quality } = row;
  const { to_inventory_status_code: inventory, from_inventory_status_code: restored } = row;
  const ownership = row.ownership_type_code;
  if (wh === null || loc === null || quality === null || inventory === null ||
      restored === null || ownership === null) {
    throw new Error(`반출 원장 라인의 도착 끝점이 비었다: ${transferNo} #${row.line_no}`);
  }
  return {
    warehouseId: wh, locationId: loc, qualityStatusCode: quality, inventoryStatusCode: inventory,
    restoredInventoryStatusCode: restored, ownershipTypeCode: ownership,
    ownerPartnerId: row.owner_partner_id,
  };
}

/** 본문에 «안» 실린 라인은 안 건드린다 — 전량 판정에서는 0 으로 센다. */
const receivedOf = (items: StockTransferArriveLine[], row: ArriveRow): number =>
  items.find((each) => BigInt(each.stockTransferLineId) === row.stock_transfer_line_id)
    ?.receivedQty ?? 0;

const at = (index: number, name: string, code: string, message: string): ErrorItem =>
  field(`lines[${index}].${name}`, code, message);
