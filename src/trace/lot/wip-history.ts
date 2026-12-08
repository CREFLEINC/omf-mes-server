import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest } from '../../common/pagination';
import { WIP_LOT_TYPE, liveAllocationSqlText } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { countedConsumption } from '../../core/lot/counted-consumption';

/** 계약 `WipHistoryRow`(피처 018 data-model §3) — 늘면 +, 줄면 −. */
export interface WipHistoryRow {
  at: string;
  kind: 'RESULT' | 'INPUT' | 'CHAIN' | 'ADJUST';
  qty: number;
  inputPathCode: string | null;
  workOrderId: number | null;
  workOrderNo: string | null;
  actorName: string | null;
  reasonCode: string | null;
  memo: string | null;
}

type Raw = {
  at: Date; kind: WipHistoryRow['kind']; qty: Prisma.Decimal; path: string | null; work_order_id: bigint | null; work_order_no: string | null;
  actor: string | null; reason_code: string | null; memo: string | null; id: bigint;
};

const LIVE_ALLOCATION = Prisma.raw(liveAllocationSqlText('a'));

/**
 * `GET /trace/lots/{lotId}/wip-history`(피처 018 FR-019 · contracts §9) — 반제품 LOT 의 실적 배분·투입(정정 반영, 길)·옛 자동 연결 계보·조정을
 * 한 목록으로, 최신이 위. 남은 수량 셈(`wipQuantitySqlText`)과 같은 네 원천이다. 반제품이 아니면 404.
 * 실적은 정정 반영 현재 배분만 싣고(정정으로 0 이 된 배분은 싣지 않는다), 정정본이면 사유 칸에 정정 사유 코드
 * (PRODUCTION_RESULT_CORRECT_REASON)를 실어 「정정됨」을 알린다.
 */
export async function wipHistory(prisma: PrismaService, lotId: number, query: { page?: number; size?: number }): Promise<PagedResponse<WipHistoryRow>> {
  const lot = await prisma.lot.findUnique({ where: { lot_id: lotId }, select: { lot_type_code: true } });
  if (lot === null || lot.lot_type_code !== WIP_LOT_TYPE) throw new NotFoundException('반제품 LOT 이 아닙니다.');
  const page = pageRequest(query);
  const id = BigInt(lotId);
  const union = Prisma.sql`
    SELECT pr.occurred_at AS at, 'RESULT' AS kind, a.allocated_qty AS qty, NULL::varchar AS path, pr.work_order_id, wo.work_order_no,
           w.worker_name AS actor, pr.correct_reason_code AS reason_code, NULL::text AS memo, a.production_result_lot_allocation_id AS id
      FROM production.production_result_lot_allocation a
      JOIN production.production_result pr ON pr.production_result_id = a.production_result_id
      JOIN production.work_order wo ON wo.work_order_id = pr.work_order_id
      LEFT JOIN mdm.worker w ON w.worker_id = pr.worker_id
     WHERE a.lot_id = ${id} AND a.allocated_qty > 0 AND ${LIVE_ALLOCATION}
    UNION ALL
    SELECT mc.occurred_at, 'INPUT', -mc.input_qty, mc.input_path_code, mc.work_order_id, wo.work_order_no,
           COALESCE(w.worker_name, u.user_name), NULL, CASE WHEN mc.input_path_code = 'ADMIN_CONFIRM' THEN mc.remarks END, mc.material_consumption_id
      FROM production.material_consumption mc
      JOIN production.work_order wo ON wo.work_order_id = mc.work_order_id
      LEFT JOIN mdm.worker w ON w.worker_id = mc.worker_id
      LEFT JOIN app.app_user u ON u.app_user_id = mc.created_by
     WHERE mc.lot_id = ${id}
       AND NOT EXISTS (SELECT 1 FROM production.material_consumption cx WHERE cx.corrects_consumption_id = mc.material_consumption_id) AND ${countedConsumption('mc')}
    UNION ALL
    SELECT r.occurred_at, 'CHAIN', -r.material_qty, NULL, wo.work_order_id, wo.work_order_no, u.user_name, NULL, NULL, r.lot_relation_id
      FROM trace.lot_relation r
      LEFT JOIN production.work_order wo ON wo.work_order_id = r.source_event_id
      LEFT JOIN app.app_user u ON u.app_user_id = r.created_by
     WHERE r.source_lot_id = ${id} AND r.allocation_method_code = 'FINAL_CLOSE_WIP_CHAIN'
    UNION ALL
    SELECT j.adjusted_at, 'ADJUST', j.adjust_qty, NULL, NULL, NULL, u.user_name, j.reason_code, j.memo, j.wip_lot_adjustment_id
      FROM production.wip_lot_adjustment j
      LEFT JOIN app.app_user u ON u.app_user_id = j.adjusted_by
     WHERE j.lot_id = ${id}`;
  const [rows, count] = await Promise.all([
    prisma.$queryRaw<Raw[]>`SELECT * FROM (${union}) h ORDER BY h.at DESC, h.kind, h.id DESC LIMIT ${page.take} OFFSET ${page.skip}`,
    prisma.$queryRaw<{ total: bigint }[]>`SELECT count(*) AS total FROM (${union}) h`,
  ]);
  return {
    items: rows.map((row) => ({
      at: row.at.toISOString(), kind: row.kind, qty: new Prisma.Decimal(row.qty).toNumber(), inputPathCode: row.path,
      workOrderId: row.work_order_id === null ? null : Number(row.work_order_id), workOrderNo: row.work_order_no,
      actorName: row.actor, reasonCode: row.reason_code, memo: row.memo,
    })),
    page: { page: page.page, size: page.size, total: Number(count[0]?.total ?? 0) },
  };
}
