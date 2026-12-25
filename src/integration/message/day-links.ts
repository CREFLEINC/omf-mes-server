import { Prisma } from '@prisma/client';

import { DAY_DOCUMENT_TARGET } from '../erp/day/day-document';

type Db = Pick<Prisma.TransactionClient, 'erp_day_document' | '$queryRaw'>;

/** 메시지가 어느 날의 하루 묶음이고 어느 묶음 송신으로 나가는가. */
export interface DayLink {
  sendDate: string;
  dayMessageIds: number[];
}

/** 하루 묶음과 상관없는 메시지는 맵에 없다. */
export async function dayLinks(
  db: Db, rows: readonly { integration_message_id: bigint; target_type_code: string; target_id: bigint }[],
): Promise<Map<bigint, DayLink>> {
  const bundles = rows.filter((row) => row.target_type_code === DAY_DOCUMENT_TARGET);
  const sources = rows.filter((row) => row.target_type_code !== DAY_DOCUMENT_TARGET).map((row) => row.integration_message_id);
  const [documents, merged] = await Promise.all([
    db.erp_day_document.findMany({
      where: { erp_day_document_id: { in: bundles.map((row) => row.target_id) } }, select: { erp_day_document_id: true, send_date: true },
    }),
    db.$queryRaw<{ source_message_id: bigint; send_date: Date; message_ids: bigint[] }[]>`
      SELECT l.source_message_id, min(d.send_date) AS send_date,
             array_agg(DISTINCT m.integration_message_id ORDER BY m.integration_message_id) AS message_ids
        FROM integration.erp_day_document_line l
        JOIN integration.erp_day_document d ON d.erp_day_document_id = l.erp_day_document_id
        JOIN integration.integration_message m ON m.target_type_code = ${DAY_DOCUMENT_TARGET} AND m.target_id = d.erp_day_document_id
       WHERE l.source_message_id = ANY(${sources}::bigint[])
       GROUP BY l.source_message_id`,
  ]);
  const dateOf = new Map(documents.map((row) => [row.erp_day_document_id, dateText(row.send_date)]));
  return new Map<bigint, DayLink>([
    ...bundles.flatMap((row): [bigint, DayLink][] => {
      const sendDate = dateOf.get(row.target_id);
      return sendDate === undefined ? [] : [[row.integration_message_id, { sendDate, dayMessageIds: [] }]];
    }),
    ...merged.map((row): [bigint, DayLink] => [
      row.source_message_id, { sendDate: dateText(row.send_date), dayMessageIds: row.message_ids.map(Number) },
    ]),
  ]);
}

const dateText = (date: Date): string => date.toISOString().slice(0, 10);
