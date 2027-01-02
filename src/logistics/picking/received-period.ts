import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { receivingAt } from '../shopfloor-receipt/issue-remaining';
import { TerminalListScope } from '../terminal-list-scope';

const MAX_DAYS = 31;
const DAY_MS = 86_400_000;

export interface ReceivedPeriod { shopfloorReceivedFrom?: string; shopfloorReceivedTo?: string }

/** 기간 안에 취소하지 않은 입고가 있는 지시서만(PDA 「입고 이력」의 요청별 보기 · 사용자 승인 2027-01-02). 날짜는 받을 창고 공장의 현지 날짜다. */
export async function receivedPeriodWhere(
  db: Prisma.TransactionClient, { shopfloorReceivedFrom: from, shopfloorReceivedTo: to }: ReceivedPeriod, terminal?: TerminalListScope,
): Promise<Prisma.picking_orderWhereInput> {
  if (from === undefined && to === undefined) return {};
  if (from === undefined || to === undefined) {
    throw one(field(from === undefined ? 'shopfloorReceivedFrom' : 'shopfloorReceivedTo', ERROR_CODE.REQUIRED, '시작일과 종료일을 모두 고르세요.'));
  }
  const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
  if (days < 1 || days > MAX_DAYS) throw one(field('shopfloorReceivedTo', ERROR_CODE.RANGE, '기간은 시작일부터 최대 31일까지 고를 수 있습니다.'));
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT DISTINCT po.picking_order_id AS id
      FROM logistics.shopfloor_receipt sr
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = sr.goods_issue_id
      JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      JOIN mdm.location dl ON gi.destination_type_code = 'LOCATION' AND dl.location_id = gi.destination_id
      JOIN mdm.warehouse tw ON tw.warehouse_id = dl.warehouse_id AND tw.warehouse_id <> po.warehouse_id
      JOIN mdm.plant p ON p.plant_id = tw.plant_id
     WHERE sr.status_code <> 'CANCELLED'
       AND sr.received_at >= (${from}::date)::timestamp AT TIME ZONE p.timezone_code
       AND sr.received_at < (${to}::date + 1)::timestamp AT TIME ZONE p.timezone_code ${receivingAt(terminal)}`;
  return { picking_order_id: { in: rows.map((row) => row.id) } };
}
