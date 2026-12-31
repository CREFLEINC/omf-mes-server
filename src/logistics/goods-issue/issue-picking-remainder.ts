import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { ISSUED_OUT } from '../../core/material-issue/issued-out';

/** 잔액만 잠그면 다른 전표가 이미 쓴 피킹 수량을 다시 쓸 수 있다. 라인별로 직렬화한다.
 * 출고 줄 FK가 이미 KEY SHARE를 보유하므로 NO KEY UPDATE로 잠금 승격 교착을 피한다. */
export async function assertPickingRemainder(
  tx: Prisma.TransactionClient,
  sourceType: string,
  sourceId: bigint,
  lines: readonly { pickingLineId?: bigint | null; issueQty: Prisma.Decimal }[],
): Promise<void> {
  if (sourceType !== 'PICKING_ORDER') return;
  const demanded = new Map<bigint, Prisma.Decimal>();
  for (const line of lines) {
    if (line.pickingLineId == null) continue;
    demanded.set(line.pickingLineId, (demanded.get(line.pickingLineId) ?? new Prisma.Decimal(0)).plus(line.issueQty));
  }
  if (demanded.size === 0) return;
  const locked = await tx.$queryRaw<{ picking_line_id: bigint; picked_qty: Prisma.Decimal }[]>`
    SELECT picking_line_id, picked_qty FROM logistics.picking_line
     WHERE picking_order_id = ${sourceId} AND picking_line_id IN (${Prisma.join([...demanded.keys()])})
     ORDER BY picking_line_id FOR NO KEY UPDATE`;
  if (locked.length !== demanded.size) throw one(field('lines', ERROR_CODE.INVALID, '출고 지시의 피킹 라인이 아닙니다.'));
  const issued = await tx.goods_issue_line.groupBy({
    by: ['picking_line_id'],
    where: { picking_line_id: { in: [...demanded.keys()] }, ...ISSUED_OUT },
    _sum: { issue_qty: true },
  });
  const issuedOf = new Map(issued.map((row) => [row.picking_line_id, row._sum.issue_qty ?? new Prisma.Decimal(0)]));
  const exceeded = new Set(locked.filter((line) =>
    (issuedOf.get(line.picking_line_id) ?? new Prisma.Decimal(0)).plus(demanded.get(line.picking_line_id) ?? 0).gt(line.picked_qty),
  ).map((line) => line.picking_line_id));
  const errors: ErrorItem[] = [];
  lines.forEach((line, index) => {
    if (line.pickingLineId != null && exceeded.has(line.pickingLineId)) {
      errors.push(field(`lines[${index}].issueQty`, ERROR_CODE.RANGE,
        '이미 출고한 수량을 제외한 피킹 잔량을 넘습니다. 출고 요청을 다시 확인해 주세요.'));
    }
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/** 대차에 실은 LOT 은 대차 출고로만 낸다 — 따로 내면 대차 라벨의 수량이 실물과 달라진다(사용자 승인 2026-12-31). */
export async function assertNotOnCart(
  tx: Prisma.TransactionClient, sourceType: string, lines: readonly { pickingLineId?: bigint | null; lotId: bigint }[],
): Promise<void> {
  if (sourceType !== 'PICKING_ORDER') return;
  const loaded = await tx.picking_cart_lot.findMany({
    where: { lot_id: { in: lines.map((line) => line.lotId) }, picking_cart: { voided_at: null, goods_issue_id: null } }, select: { lot_id: true, picking_line_id: true },
  });
  if (loaded.length === 0) return;
  const index = lines.findIndex((line) => loaded.some((lot) => lot.lot_id === line.lotId && (line.pickingLineId == null || lot.picking_line_id === line.pickingLineId)));
  if (index >= 0) throw one(field(`lines[${index}].lotId`, ERROR_CODE.STATE_LOCKED, '대차에 실은 자재입니다. 대차 라벨을 스캔해 출고하세요.'));
}
