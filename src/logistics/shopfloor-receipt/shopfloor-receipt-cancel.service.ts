import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { WriteTransaction } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PrismaService } from '../../prisma/prisma.service';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { ShopfloorReceiptQueryService } from './shopfloor-receipt-query.service';
import { ShopfloorReceiptDetail } from './shopfloor-receipt-view';

export interface ShopfloorReceiptCancel {
  versionNo: number;
  cancelReason: string;
}

const CANCELLED = 'CANCELLED';
const PUTAWAY_PENDING = 'PENDING';

const locked = (message: string): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

/**
 * 생산창고 입고(수령) 취소 — 받은 양을 다시 이동 중으로 돌리고 출고를 다시 받을 수 있게 한다(사용자 결정 2026-12-20).
 * 수령 뒤 그 LOT 이 수령 위치에서 움직였으면 막는다. 켜기 전 출고의 수령은 재고를 옮기지 않았으므로 전표만 취소한다.
 */
@Injectable()
export class ShopfloorReceiptCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly queries: ShopfloorReceiptQueryService,
  ) {}

  async cancel(
    id: number, body: ShopfloorReceiptCancel, actor: LogisticsWriteActor,
    transact: WriteTransaction<ShopfloorReceiptDetail> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<ShopfloorReceiptDetail> {
    // PDA 취소는 계정이 없다 — 작업자는 `cancelled_worker_id` 에, 단말은 감사 사건에 남는다.
    const userId = actor.appUserId === undefined ? null : BigInt(actor.appUserId);
    return transact(async (tx) => {
      const [row] = await tx.$queryRaw<{ status_code: string; version_no: number; created_at: Date }[]>`
        SELECT status_code, version_no, created_at FROM logistics.shopfloor_receipt WHERE shopfloor_receipt_id = ${id} FOR UPDATE`;
      if (row === undefined) throw new NotFoundException('없는 생산창고 입고입니다.');
      if (row.status_code === CANCELLED) throw locked('이미 취소한 수령입니다.');
      if (row.version_no !== body.versionNo) assertUpdated(0);

      const lines = await tx.shopfloor_receipt_line.findMany({
        where: { shopfloor_receipt_id: id },
        select: {
          inventory_transaction_line: { select: { inventory_transaction_line_id: true, inventory_transaction_id: true, business_date: true } },
          putaway_task: { select: { status_code: true } },
          lot_id: true,
          lot: { select: { lot_no: true } },
        },
      });
      const putAway = lines.filter((line) => line.putaway_task.some((task) => ![PUTAWAY_PENDING, CANCELLED].includes(task.status_code)));
      if (putAway.length > 0) throw locked(`적치를 마친 수령은 취소할 수 없습니다. LOT: ${lotNos(putAway)}`);

      // 투입 스캔은 원장을 움직이지 않아 아래 원장 검사에 안 걸린다 — 수령만 사라지고 투입은 남는다.
      const consumed = await tx.material_consumption.findMany({
        where: { lot_id: { in: lines.map((line) => line.lot_id) }, ...COUNTED_CONSUMPTION, recorded_at: { gt: row.created_at } },
        select: { lot_id: true }, distinct: ['lot_id'],
      });
      if (consumed.length > 0) {
        const lotIds = new Set(consumed.map((c) => c.lot_id));
        throw locked(`투입한 LOT 이 있어 수령을 취소할 수 없습니다. 투입을 먼저 취소하세요. LOT: ${lotNos(lines.filter((line) => lotIds.has(line.lot_id)))}`);
      }

      const ledger = lines.flatMap((line) => (line.inventory_transaction_line === null ? [] : [line.inventory_transaction_line]));
      if (ledger.length > 0) {
        const moved = await movedLots(tx, ledger.map((line) => line.inventory_transaction_line_id));
        if (moved.length > 0) throw locked(`수령 뒤 옮기거나 쓴 LOT 이 있어 취소할 수 없습니다. LOT: ${moved.join(', ')}`);
        await this.posting.reverse(tx, {
          inventoryTransactionId: ledger[0].inventory_transaction_id,
          // 수령 원장의 업무일이다 — `:cancel` 이 업무일을 받지 않는다(C-8 · 문서 취소와 같다).
          businessDate: ledger[0].business_date.toISOString().slice(0, 10),
          occurredAt: new Date(),
          ...(actor.appUserId === undefined ? {} : { createdBy: actor.appUserId }),
        });
      }

      await tx.putaway_task.updateMany({
        where: { shopfloor_receipt_line: { shopfloor_receipt_id: id }, status_code: PUTAWAY_PENDING },
        data: { status_code: CANCELLED, updated_by: userId, version_no: { increment: 1 } },
      });
      await tx.shopfloor_receipt.update({
        where: { shopfloor_receipt_id: id },
        data: {
          status_code: CANCELLED, cancelled_at: new Date(), cancelled_by: userId, cancelled_worker_id: actor.workerId ?? null,
          cancel_reason: body.cancelReason, updated_by: userId, version_no: { increment: 1 },
        },
      });
      if (actor.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
        actor: actor.terminalAudit, targetTypeCode: 'SHOPFLOOR_RECEIPT', targetId: BigInt(id), eventTypeCode: 'CANCEL',
      });
      return this.queries.get(id, tx);
    });
  }
}

function lotNos(lines: { lot: { lot_no: string } }[]): string {
  return [...new Set(lines.map((line) => line.lot.lot_no))].join(', ');
}

/**
 * 받은 재고가 수령 자리를 떠났는가 — 수령 뒤 그 LOT 이 수령 위치에서 빠진 원장(투입·출고·이관·이동·조정·실사)이 있거나,
 * 그 자리의 가용(피킹·예약·보류 뒤)이 받은 양보다 적으면 그 LOT 이다.
 * 이동 중 재고도 같은 자리에 선다 — 나머지를 받거나 되돌린 원장(이동 중에서 빠짐)과 다른 수령을 취소한 원장은 받은 재고를 옮긴 것이 아니다.
 */
async function movedLots(tx: Prisma.TransactionClient, ledgerLineIds: bigint[]): Promise<string[]> {
  const rows = await tx.$queryRaw<{ lot_no: string }[]>`
    WITH received AS (
      SELECT * FROM inventory.inventory_transaction_line WHERE inventory_transaction_line_id = ANY(${ledgerLineIds}::bigint[])
    ), need AS (
      SELECT to_warehouse_id, to_location_id, item_id, lot_id, to_quality_status_code, to_inventory_status_code,
             ownership_type_code, owner_partner_id, sum(qty) AS qty
        FROM received GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
    )
    SELECT DISTINCT l.lot_no FROM (
      SELECT r.lot_id FROM received r
        JOIN inventory.inventory_transaction_line x
          ON x.lot_id = r.lot_id AND x.from_location_id = r.to_location_id
         AND x.inventory_transaction_line_id > r.inventory_transaction_line_id
         AND x.from_inventory_status_code IS DISTINCT FROM 'IN_TRANSIT'
        JOIN inventory.inventory_transaction t
          ON t.inventory_transaction_id = x.inventory_transaction_id AND t.business_date = x.business_date
         AND t.transaction_type_code <> 'SHOPFLOOR_RECEIPT'
      UNION
      SELECT n.lot_id FROM need n
        LEFT JOIN inventory.inventory_balance b
          ON b.warehouse_id = n.to_warehouse_id AND b.location_id = n.to_location_id AND b.item_id = n.item_id
         AND b.lot_id = n.lot_id AND b.quality_status_code = n.to_quality_status_code
         AND b.inventory_status_code = n.to_inventory_status_code AND b.ownership_type_code = n.ownership_type_code
         AND b.owner_partner_id IS NOT DISTINCT FROM n.owner_partner_id
       WHERE coalesce(b.available_qty, 0) < n.qty
    ) m JOIN trace.lot l ON l.lot_id = m.lot_id
     ORDER BY l.lot_no`;
  return rows.map((row) => row.lot_no);
}
