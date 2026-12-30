import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PICKING_SPLIT_SOURCE } from '../../core/lot';
import { ISSUED_OUT } from '../../core/material-issue/issued-out';

type Tx = Prisma.TransactionClient;

const PICKING_ORDER = 'PICKING_ORDER';
const ZERO = new Prisma.Decimal(0);

interface IssueLine {
  lotId: bigint;
  issueQty: Prisma.Decimal;
  pickingLineId?: bigint | null;
}

/**
 * 피킹 때 나눈 봉지의 출고 줄 검사(사용자 결정 2026-12-21) — 원천 `PICKING_ORDER` 출고만.
 * - 봉지 LOT 줄: 그 피킹 라인의 봉지여야 하고(봉지의 원천 id = 피킹 라인), 봉지 전량을 낸다. 봉지를 한 번에 모두 낼
 *   필요는 없다 — 부피 큰 자재는 여러 번에 나눠 나간다.
 * - 원래 LOT 줄: 그 라인에 안 나간 봉지가 있으면 «봉지 밖에서 집힌 양»까지만 낸다. 잔액의 picked 는 라인을 가리지 않아
 *   같은 상자를 다른 라인이 집었으면 그 몫까지 소진해 버린다 — 라인 기준으로 막고 봉지 LOT 으로 내라고 알린다.
 *   봉지 밖 양 = 라인이 집은 양 − 이미 나간 양 − 아직 집힌 봉지 양.
 * 라인 잠금은 앞선 피킹 잔량 검사(`assertPickingRemainder`)가 이미 잡았다.
 */
export async function assertPickBagLines(
  tx: Tx, header: { sourceDocumentTypeCode: string }, lines: readonly IssueLine[],
): Promise<void> {
  if (header.sourceDocumentTypeCode !== PICKING_ORDER || lines.length === 0) return;
  const lotIds = [...new Set(lines.map((line) => line.lotId))];
  const pickingLineIds = [...new Set(lines.flatMap((line) => (line.pickingLineId == null ? [] : [line.pickingLineId])))];
  const [bags, bagPicked] = await Promise.all([
    tx.lot.findMany({ where: { lot_id: { in: lotIds }, source_type_code: PICKING_SPLIT_SOURCE }, select: { lot_id: true, source_id: true } }),
    tx.$queryRaw<{ picking_line_id: bigint; picked: Prisma.Decimal }[]>`
      SELECT l.source_id AS picking_line_id, SUM(b.picked_qty) AS picked FROM trace.lot l
        JOIN inventory.inventory_balance b ON b.lot_id = l.lot_id
       WHERE l.source_type_code = ${PICKING_SPLIT_SOURCE} AND l.source_id = ANY(${pickingLineIds}::bigint[])
       GROUP BY l.source_id
      HAVING SUM(b.picked_qty) > 0`,
  ]);
  // 봉지 없이 집은 출고(지금 대부분)는 여기서 끝난다.
  if (bags.length === 0 && bagPicked.length === 0) return;
  const [pickingLines, issued] = await Promise.all([
    tx.picking_line.findMany({ where: { picking_line_id: { in: pickingLineIds } }, select: { picking_line_id: true, lot_id: true, picked_qty: true } }),
    tx.goods_issue_line.groupBy({ by: ['picking_line_id'], where: { picking_line_id: { in: pickingLineIds }, ...ISSUED_OUT }, _sum: { issue_qty: true } }),
  ]);
  const ownerOf = new Map(bags.map((bag) => [bag.lot_id, bag.source_id]));
  // 닫힌 피킹에서 선반에 남은 소포장을 다른 피킹 라인이 통째로 집으면 그 라인의 LOT 이다(사용자 결정 2026-12-21).
  const lineLotOf = new Map(pickingLines.map((line) => [line.picking_line_id, line.lot_id]));
  const bagPickedOf = new Map(bagPicked.map((row) => [row.picking_line_id, new Prisma.Decimal(row.picked)]));
  const issuedOf = new Map(issued.map((row) => [row.picking_line_id, row._sum.issue_qty ?? ZERO]));

  const errors: ErrorItem[] = [];
  const bagStock = bags.length === 0 ? new Map<bigint, Prisma.Decimal>() : await onHandOf(tx, bags.map((bag) => bag.lot_id));
  for (const [index, line] of lines.entries()) {
    const owner = ownerOf.get(line.lotId);
    if (owner === undefined || (line.pickingLineId != null && lineLotOf.get(line.pickingLineId) === line.lotId)) continue;
    if (owner !== line.pickingLineId) {
      errors.push(field(`lines[${index}].lotId`, ERROR_CODE.INVALID, '이 출고 목록에 없는 LOT 입니다. 라벨을 다시 확인하세요.'));
      continue;
    }
    const stock = bagStock.get(line.lotId) ?? ZERO;
    // 재고가 없으면(이미 나간 봉지) 잔액 판정의 「재고가 없습니다」가 알린다.
    if (stock.greaterThan(0) && !stock.equals(line.issueQty)) {
      errors.push(field(`lines[${index}].issueQty`, ERROR_CODE.RANGE, `피킹할 때 나눈 LOT 은 통째로만 출고할 수 있습니다. 출고 수량을 LOT 수량(${stock.toString()})과 같게 하세요.`));
    }
  }

  for (const pickingLine of pickingLines) {
    const inBags = bagPickedOf.get(pickingLine.picking_line_id);
    if (inBags === undefined) continue;
    const boxLines = [...lines.entries()].filter(([, line]) => line.pickingLineId === pickingLine.picking_line_id && line.lotId === pickingLine.lot_id);
    if (boxLines.length === 0) continue;
    const demanded = boxLines.reduce((sum, [, line]) => sum.plus(line.issueQty), ZERO);
    const outsideBags = pickingLine.picked_qty.minus(issuedOf.get(pickingLine.picking_line_id) ?? ZERO).minus(inBags);
    if (demanded.greaterThan(outsideBags)) {
      errors.push(field(`lines[${boxLines[0][0]}].lotId`, ERROR_CODE.INVALID, '이 자재는 피킹할 때 새 번호로 나눠 두었습니다. 새로 붙인 라벨을 스캔하세요.'));
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

async function onHandOf(tx: Tx, lotIds: bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  const rows = await tx.inventory_balance.groupBy({ by: ['lot_id'], where: { lot_id: { in: lotIds } }, _sum: { on_hand_qty: true } });
  return new Map(rows.map((row) => [row.lot_id as bigint, row._sum.on_hand_qty ?? ZERO]));
}
