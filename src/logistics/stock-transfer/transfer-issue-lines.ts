import { Prisma } from '@prisma/client';

import { TransferIssuePiece, TransferLineWriteInput } from './transfer-posting';

/**
 * 반출 원장 줄을 전표 줄에 잇는다 — 도착이 전표 줄마다 원장 줄 «하나»를 되읽으므로, 상태가 다른 잔액 행에서 나눠 낸 줄은 전표 줄도 나눈다.
 * 첫 조각은 원래 줄에 싣고 나머지는 같은 LOT · 위치의 줄을 마지막 번호 뒤에 덧붙인다(출고의 `writeIssuedPieces` 와 같다).
 */
export async function linkIssuedPieces(
  tx: Prisma.TransactionClient,
  input: { stockTransferId: bigint; lines: readonly TransferLineWriteInput[]; pieces: readonly TransferIssuePiece[]; createdBy: number | undefined },
): Promise<void> {
  let lineNo = input.lines.length;
  const linked = new Set<number>();
  for (const { lineIndex, qty, ledgerLineId } of input.pieces) {
    const line = input.lines[lineIndex];
    const written = { requested_qty: qty, shipped_qty: qty, issue_transaction_line_id: ledgerLineId };
    if (!linked.has(lineIndex)) {
      linked.add(lineIndex);
      await tx.stock_transfer_line.update({ where: { stock_transfer_line_id: line.stockTransferLineId }, data: written });
      continue;
    }
    lineNo += 1;
    await tx.stock_transfer_line.create({
      data: {
        ...written, stock_transfer_id: input.stockTransferId, line_no: lineNo, item_id: line.itemId, lot_id: line.lotId, uom_id: line.uomId,
        from_location_id: line.fromLocationId, to_location_id: line.toLocationId, created_by: input.createdBy ?? null,
      },
    });
  }
}
