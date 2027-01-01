import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../common/errors';
import type { WriteTransaction } from '../../common/master';
import type { components } from '../../contracts/logistics';
import { blockAvailable, releaseShortages } from '../../core/inventory-posting/shortage-block';
import { lockLots } from '../../core/lot/lot-picking-lock';
import { PICKABLE_BALANCE } from '../../core/picking';
import type { InventoryWriteActor } from '../inventory-write-actor';

type Schemas = components['schemas'];
type Tx = Prisma.TransactionClient;

const ZERO = new Prisma.Decimal(0);

/** PDA 「실재고 부족」(사용자 승인 2027-01-01) — 실물이 없는 수량을 묶어 가용에서 빼거나, 실물을 찾으면 되돌린다. 보유와 원장은 건드리지 않는다. */
@Injectable()
export class StockShortageService {
  async record(body: Schemas['StockShortageCreate'], actor: InventoryWriteActor, transact: WriteTransaction<Schemas['StockShortage']>): Promise<Schemas['StockShortage']> {
    const { terminalAudit } = actor;
    if (terminalAudit === undefined) throw new UnauthorizedException('PDA 에서만 기록할 수 있습니다.');
    return transact(async (tx) => {
      const { warehouse_id: warehouseId } = await tx.location.findUniqueOrThrow({ where: { location_id: body.locationId }, select: { warehouse_id: true } });
      if (body.pickingOrderId !== undefined
        && await tx.picking_order.count({ where: { picking_order_id: body.pickingOrderId, warehouse_id: warehouseId } }) === 0) {
        throw one(field('pickingOrderId', ERROR_CODE.INVALID, '이 창고의 피킹 지시가 아닙니다.'));
      }
      const rows = await lockPickable(tx, body.locationId, body.itemId);
      const available = rows.reduce((sum, row) => sum.plus(row.available_qty ?? ZERO), ZERO);
      if (rows.length === 0) throw one(field('locationId', ERROR_CODE.INVALID, '이 위치에는 집을 수 있는 이 자재의 재고가 없습니다.'));
      if (!available.equals(body.expectedQty)) {
        throw new ConflictException('user', '그사이 재고 수량이 바뀌었습니다. 수량을 다시 확인하세요.', {
          code: 'SHORTAGE_QTY_CHANGED', meta: { availableQty: available.toNumber() },
        });
      }
      const shortage = await tx.stock_shortage.create({
        data: {
          warehouse_id: warehouseId, location_id: body.locationId, item_id: body.itemId, uom_id: rows[0].uom_id, reason_code: body.reasonCode,
          picking_order_id: body.pickingOrderId ?? null, worker_id: terminalAudit.workerId, terminal_id: terminalAudit.terminalId,
          stock_shortage_line: {
            createMany: { data: rows.map((row) => ({ inventory_balance_id: row.inventory_balance_id, lot_id: row.lot_id as bigint, qty: row.available_qty as Prisma.Decimal })) },
          },
        },
        select: { stock_shortage_id: true },
      });
      // 잠근 행이라 available_qty 는 위에서 읽은 그 값이다.
      await blockAvailable(tx, rows.map((row) => row.inventory_balance_id));
      await recordTerminalWorkerAudit(tx, { actor: terminalAudit, targetTypeCode: 'STOCK_SHORTAGE', targetId: shortage.stock_shortage_id, eventTypeCode: 'CREATE' });
      return { stockShortageId: Number(shortage.stock_shortage_id), lots: byLot(rows) };
    });
  }

  async cancel(body: Schemas['StockShortageCancel'], actor: InventoryWriteActor, transact: WriteTransaction<Schemas['StockShortageCancelResult']>): Promise<Schemas['StockShortageCancelResult']> {
    return transact(async (tx) => {
      const balances = await tx.$queryRaw<{ inventory_balance_id: bigint }[]>`
        SELECT inventory_balance_id FROM inventory.inventory_balance
         WHERE lot_id = ${body.lotId} AND location_id = ${body.locationId}
         ORDER BY inventory_balance_id FOR UPDATE`;
      const released = await releaseShortages(tx, balances.map((row) => row.inventory_balance_id), {
        statusCode: 'CANCELLED', releasedBy: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
        releasedWorkerId: actor.workerId ?? null, inventoryAdjustmentId: null,
      });
      if (released.isZero()) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [{
          scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '이 위치의 이 LOT 에는 취소할 실재고 부족 기록이 없습니다.',
        }]);
      }
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: 'LOT', targetId: BigInt(body.lotId), eventTypeCode: 'SHORTAGE_CANCEL',
          after: { locationId: body.locationId, releasedQty: released.toNumber() },
        });
      }
      return { ...body, releasedQty: released.toNumber() };
    });
  }
}

/** 이 위치 · 품목의 집을 수 있는 잔액 행 — LOT → 잔액 순서로 잠근 뒤 다시 읽는다(피킹 · 보류와 같은 순서). */
async function lockPickable(tx: Tx, locationId: number, itemId: number) {
  const where = { ...PICKABLE_BALANCE, location_id: locationId, item_id: itemId, lot_id: { not: null } };
  const seen = await tx.inventory_balance.findMany({ where, select: { inventory_balance_id: true, lot_id: true } });
  if (seen.length === 0) return [];
  await lockLots(tx, seen.map((row) => row.lot_id as bigint));
  const ids = seen.map((row) => row.inventory_balance_id);
  await tx.$queryRaw`
    SELECT inventory_balance_id FROM inventory.inventory_balance WHERE inventory_balance_id = ANY(${ids}::bigint[])
     ORDER BY inventory_balance_id FOR UPDATE`;
  return tx.inventory_balance.findMany({
    where: { ...where, inventory_balance_id: { in: ids } }, orderBy: { inventory_balance_id: 'asc' },
    select: { inventory_balance_id: true, lot_id: true, uom_id: true, available_qty: true, lot: { select: { lot_no: true } } },
  });
}

function byLot(rows: Awaited<ReturnType<typeof lockPickable>>): Schemas['StockShortage']['lots'] {
  const lots = new Map<bigint, { lotId: number; lotNo: string; qty: Prisma.Decimal }>();
  for (const row of rows) {
    const lotId = row.lot_id as bigint;
    const qty = (lots.get(lotId)?.qty ?? ZERO).plus(row.available_qty ?? ZERO);
    lots.set(lotId, { lotId: Number(lotId), lotNo: row.lot?.lot_no ?? '', qty });
  }
  return [...lots.values()].map((lot) => ({ ...lot, qty: lot.qty.toNumber() }));
}
