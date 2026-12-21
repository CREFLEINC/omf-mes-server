import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PageMeta, pageRequest, pagedResponse } from '../../common/pagination';
import { firstOnTimeDate } from '../../core/calendar/issue-work-date';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { MovementRange, movementLines } from './movement-lines';

export interface MovementQuery extends MovementRange {
  itemId?: number;
  resultCode?: ResultCode;
  page?: number;
  size?: number;
}

/** 나쁜 것부터 — 여럿에 걸리면 앞의 것이다(계약 `WarehouseMovementItem.resultCode`). */
const RESULT_CODES = ['QTY_DIFFERENCE', 'RECEIPT_LATE', 'RETURN_LATE', 'IN_TRANSIT', 'MATCHED'] as const;
type ResultCode = (typeof RESULT_CODES)[number];
const MAX_DAYS = 92;

interface ItemRow {
  item_id: bigint;
  item_code: string;
  item_name: string;
  uom_code: string;
  issued_qty: Prisma.Decimal;
  received_qty: Prisma.Decimal;
  issue_in_transit_qty: Prisma.Decimal;
  difference_qty: Prisma.Decimal;
  returned_qty: Prisma.Decimal;
  return_received_qty: Prisma.Decimal;
  result_code: ResultCode;
}

export interface MovementItem {
  itemId: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  issuedQty: number;
  receivedQty: number;
  issueInTransitQty: number;
  differenceQty: number;
  returnedQty: number;
  returnReceivedQty: number;
  resultCode: ResultCode;
}

/** 창고 간 수불 — 품목 목록(웹 W-02-12 · B1 · 사용자 결정 2026-12-20 · 2026-12-21). */
@Injectable()
export class WarehouseMovementQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MovementQuery): Promise<{ items: MovementItem[]; page: PageMeta; resultCounts: Record<ResultCode, number> }> {
    assertRange(query);
    const page = pageRequest(query);
    const items = await this.items(query);
    const picked = query.resultCode === undefined ? Prisma.sql`TRUE` : Prisma.sql`m.result_code = ${query.resultCode}`;
    const [rows, counts] = await Promise.all([
      this.prisma.$queryRaw<ItemRow[]>`${items}
        SELECT m.* FROM items m WHERE ${picked}
         ORDER BY array_position(${[...RESULT_CODES]}::text[], m.result_code), m.item_code
         LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ result_code: ResultCode; n: bigint }[]>`${items}
        SELECT m.result_code, COUNT(*) AS n FROM items m GROUP BY m.result_code`,
    ]);
    const resultCounts = Object.fromEntries(RESULT_CODES.map((code) => [code, 0])) as Record<ResultCode, number>;
    for (const row of counts) resultCounts[row.result_code] = Number(row.n);
    const total = query.resultCode === undefined
      ? Object.values(resultCounts).reduce((sum, n) => sum + n, 0) : resultCounts[query.resultCode];
    return { ...pagedResponse(rows.map(itemOf), total, page), resultCounts };
  }

  /** 품목마다 한 줄 — 결과는 줄들의 차이 · 지연 · 이동 중으로 정한다. */
  private async items(query: MovementQuery): Promise<Prisma.Sql> {
    const item = query.itemId === undefined ? Prisma.sql`TRUE` : Prisma.sql`l.item_id = ${BigInt(query.itemId)}`;
    return Prisma.sql`${movementLines(query, await this.lateBefore(query.plantId))}, items AS (
      SELECT i.item_id, i.item_code, i.item_name, u.uom_code,
             COALESCE(SUM(l.sent_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS issued_qty,
             COALESCE(SUM(l.received_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS received_qty,
             COALESCE(SUM(l.in_transit_qty) FILTER (WHERE l.direction_code = 'ISSUE'), 0) AS issue_in_transit_qty,
             SUM(l.difference_qty) AS difference_qty,
             COALESCE(SUM(l.sent_qty) FILTER (WHERE l.direction_code = 'RETURN'), 0) AS returned_qty,
             COALESCE(SUM(l.received_qty) FILTER (WHERE l.direction_code = 'RETURN'), 0) AS return_received_qty,
             CASE WHEN SUM(l.difference_qty) > 0 THEN 'QTY_DIFFERENCE'
                  WHEN bool_or(l.late AND l.direction_code = 'ISSUE') THEN 'RECEIPT_LATE'
                  WHEN bool_or(l.late AND l.direction_code = 'RETURN') THEN 'RETURN_LATE'
                  WHEN SUM(l.in_transit_qty) > 0 THEN 'IN_TRANSIT'
                  ELSE 'MATCHED' END AS result_code
        FROM lines l
        JOIN mdm.item i ON i.item_id = l.item_id
        JOIN mdm.uom u ON u.uom_id = i.base_uom_id
       WHERE ${item}
       GROUP BY i.item_id, i.item_code, i.item_name, u.uom_code
    )`;
  }

  /** 이 날짜보다 먼저 보낸 것은 지금 지연이다 — 공장 현지 오늘 · 주간 근무일로 센다. */
  private async lateBefore(plantId: number): Promise<string> {
    const plant = await this.prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
    if (plant === null) throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.')]);
    const today = localDate(new Date(), plant.timezone_code);
    return firstOnTimeDate(today, await weeklyWorkingDays(this.prisma, BigInt(plantId), today));
  }
}

function assertRange(query: MovementRange): void {
  const span = (Date.parse(`${query.dateTo}T00:00:00Z`) - Date.parse(`${query.dateFrom}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span >= MAX_DAYS) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('dateTo', ERROR_CODE.RANGE, `기간은 시작일보다 뒤여야 하고 ${MAX_DAYS}일을 넘을 수 없습니다.`),
    ]);
  }
}

function itemOf(row: ItemRow): MovementItem {
  return {
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    uomCode: row.uom_code,
    issuedQty: Number(row.issued_qty),
    receivedQty: Number(row.received_qty),
    issueInTransitQty: Number(row.issue_in_transit_qty),
    differenceQty: Number(row.difference_qty),
    returnedQty: Number(row.returned_qty),
    returnReceivedQty: Number(row.return_received_qty),
    resultCode: row.result_code,
  };
}
