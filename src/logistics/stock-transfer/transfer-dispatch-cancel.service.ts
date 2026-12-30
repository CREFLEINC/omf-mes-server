import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { recordTerminalWorkerAudit, TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { assertUpdated } from '../../common/optimistic-lock';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PrismaService } from '../../prisma/prisma.service';
import { DISPATCH_CANCELABLE_TYPES, HANDLED_RESOLUTION_STATUSES, StockTransferQueryService } from './stock-transfer-query.service';
import { StockTransferView } from './stock-transfer-view';

const TYPE = 'STOCK_TRANSFER';
const STATE_COLUMN = 'logistics.stock_transfer.status_code';
const DISPATCH_CANCEL = 'transfer-dispatch-cancel';

interface LockedTransfer {
  stock_transfer_no: string;
  transfer_type_code: string;
  status_code: string;
  received_at: Date | null;
  version_no: number;
}

const blocked = (code: string, message: string): ContractException =>
  new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code, message }]);

/**
 * 받기 전 재고 이동의 반출을 결재 없이 취소한다(사용자 결정 2026-12-25) — 보낸 기록을 없던 일로 한다. 반출 원장을 되돌려
 * 재고가 보낸 위치 · 보낼 때의 상태로 돌아가고, ERP 에 보낸 이동이면 코어가 취소 행을 넣는다.
 * 관리웹 「되돌림」(`movement-difference.service.ts`)은 보냈다가 돌아온 것으로 적는 다른 길이다.
 */
@Injectable()
export class TransferDispatchCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly posting: InventoryPostingService,
    private readonly documentState: DocumentStateService,
    private readonly queries: StockTransferQueryService,
  ) {}

  async cancel(stockTransferId: bigint, version: number, reason: string, actor: TerminalWorkerAuditActor): Promise<StockTransferView> {
    const cancelledAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      // 도착 · 분실/되돌림 처리와 같은 행을 잠근다 — 판정과 역처리 사이에 끼어들지 못한다.
      const [locked] = await tx.$queryRaw<LockedTransfer[]>`
        SELECT stock_transfer_no, transfer_type_code, status_code, received_at, version_no
          FROM logistics.stock_transfer
         WHERE stock_transfer_id = ${stockTransferId}
           FOR UPDATE`;
      if (locked === undefined) throw new NotFoundException('없는 재고 이동입니다.');
      if (!DISPATCH_CANCELABLE_TYPES.includes(locked.transfer_type_code)) {
        throw new ContractException(HttpStatus.BAD_REQUEST, [
          { scope: 'screen', code: ERROR_CODE.TYPE_NOT_CANCELABLE, message: '공장간 반송은 취소할 수 없습니다.' },
        ]);
      }
      if (locked.status_code === 'CANCELLED') throw blocked(ERROR_CODE.ALREADY_CANCELLED, '이미 취소한 이동입니다.');
      // 일부만 받은 이동도 `REGISTERED` 다 — 받았는지는 도착 시각이 말한다.
      if (locked.received_at !== null) {
        throw blocked(ERROR_CODE.STATE_LOCKED, '수령이 완료된 재고 이동은 취소할 수 없습니다. 재고를 되돌리려면 수령 창고에서 다시 이동 처리해 주세요.');
      }
      const transition = this.documentState.assertTransition(STATE_COLUMN, DISPATCH_CANCEL, locked.status_code);
      const handled = await tx.in_transit_resolution.count({
        where: { stock_transfer_line: { stock_transfer_id: stockTransferId }, status_code: { in: HANDLED_RESOLUTION_STATUSES } },
      });
      if (handled > 0) throw blocked(ERROR_CODE.STATE_LOCKED, '분실 · 되돌림으로 처리했거나 결재 중인 이동은 취소할 수 없습니다.');
      // 상태를 가른 «뒤»다 — 받는 창고가 먼저 받아 버전이 오른 이동은 「다시 읽으세요」가 아니라 「이미 받았다」를 듣는다.
      if (locked.version_no !== version) assertUpdated(0);

      await tx.document_cancellation.create({
        data: {
          document_type_code: TYPE,
          document_id: stockTransferId,
          previous_status_code: locked.status_code,
          reason_detail: reason,
          cancelled_at: cancelledAt,
          cancelled_worker_id: actor.workerId,
          cancelled_terminal_id: actor.terminalId,
        },
      });
      const ledgers = await tx.inventory_transaction.findMany({
        where: {
          source_document_type_code: TYPE,
          source_document_id: stockTransferId,
          // 적치도 같은 판별자에 적치 작업 id 를 적어 id 가 겹친다 — 이 이동의 반출 · 도착 번호로만 찾는다(`document-progress-query.service.ts` 와 같다).
          transaction_no: { in: [locked.stock_transfer_no, `${locked.stock_transfer_no}-A`] },
        },
        select: { inventory_transaction_id: true, business_date: true },
      });
      // 받기 전 이동의 원장은 반출 하나다(도착이 둘째를 세운다) — 조용히 첫 행을 고르지 않는다.
      if (ledgers.length !== 1) throw new Error(`받기 전 재고 이동의 원장이 ${String(ledgers.length)} 행이다: ${String(stockTransferId)}`);
      await this.posting.reverse(tx, {
        inventoryTransactionId: ledgers[0].inventory_transaction_id,
        // ⛔ 원 반출의 영업일이다 — 취소가 영업일을 받지 않는다(C-8 · 물류 문서 취소와 같다).
        businessDate: ledgers[0].business_date.toISOString().slice(0, 10),
        occurredAt: cancelledAt,
      });
      const changed = await tx.stock_transfer.updateMany({
        where: { stock_transfer_id: stockTransferId, version_no: locked.version_no },
        data: { status_code: transition.to, version_no: { increment: 1 } },
      });
      assertUpdated(changed.count);
      await recordTerminalWorkerAudit(tx, { actor, targetTypeCode: TYPE, targetId: stockTransferId, eventTypeCode: 'CANCEL' });
    });
    return (await this.queries.get(Number(stockTransferId))).stockTransfer;
  }
}
