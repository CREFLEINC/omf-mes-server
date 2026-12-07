import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { STOCK_DIRECT_REGISTRATION_SOURCE, labelQtyChangedSql, lotAdjustedQtySql, materialLotLabelQtySql } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';

const FAILED = 'FAILED';
const LABEL_STATES = ['UNPRINTED', 'PRINTED'] as const;
type LabelState = (typeof LABEL_STATES)[number];
const LABEL_TYPE_SQL = Prisma.sql`CASE WHEN l.lot_type_code = 'MATERIAL' THEN 'MATERIAL_LOT_LABEL' ELSE 'PRODUCTION_LOT_LABEL' END`;

export interface DirectRegistrationLotQuery {
  plantId: number;
  labelState?: string;
  lotNo?: string;
  page?: number;
  size?: number;
}

/** 계약 `DirectRegistrationLot` — POP 「직접 등록 LOT 라벨」 한 줄. */
export interface DirectRegistrationLotView {
  lotId: number;
  lotNo: string;
  lotTypeCode: string;
  statusCode: string;
  documentTypeCode: 'MATERIAL_LOT_LABEL' | 'PRODUCTION_LOT_LABEL';
  item: { itemId: number; itemCode: string; itemName: string };
  qty: number;
  /** 라벨에 찍을 수량 — 자재는 부분 출고로 떼어 낸 양을 뺀다(omf-all-around#407). 재고 조정 증감은 더한다(#458). */
  labelQty: number;
  /** 마지막 라벨 뒤에 재고 조정으로 수량이 바뀌었다 — 화면의 「수량 변경」 표시(omf-all-around#458). */
  labelQtyChanged: boolean;
  uomCode: string;
  registrationNo: string;
  manufacturedOn: string | null;
  place: string | null;
  postedAt: string;
  labelIssue: { issueCount: number; lastIssueSeq: number; lastPrintOutcomeCode: string | null; lastIssuedAt: string } | null;
}

export type DirectRegistrationLotList = PagedResponse<DirectRegistrationLotView> & { unprintedCount: number };

interface Row {
  lot_id: bigint; lot_no: string; lot_type_code: string; status_code: string;
  item_id: bigint; item_code: string; item_name: string; qty: Prisma.Decimal; label_qty: Prisma.Decimal; label_qty_changed: boolean; uom_code: string;
  registration_no: string; manufactured_on: Date | null; place: string | null; posted_at: Date;
  issue_count: bigint | null; last_issue_seq: number | null; last_outcome: string | null; last_issued_at: Date | null;
}

/**
 * 재고 직접 등록으로 만든 LOT 의 라벨 목록(POP 「직접 등록 LOT 라벨」 · omf-all-around#376). 자재는 자재 LOT 라벨,
 * 생산 · 반제품은 생산 LOT 라벨을 본다. 미출력 = 그 라벨 발행 기록이 없거나 마지막 인쇄가 실패(분할 LOT 라벨과 같은 규칙).
 */
@Injectable()
export class DirectRegistrationLotQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: DirectRegistrationLotQuery): Promise<DirectRegistrationLotList> {
    const page = pageRequest({ page: query.page, size: query.size });
    const state = labelState(query.labelState);
    const unprinted = Prisma.sql`(issue_count IS NULL OR last_outcome = ${FAILED})`;
    const where = state === 'UNPRINTED' ? unprinted : Prisma.sql`NOT ${unprinted}`;
    const lotNo = query.lotNo?.trim();
    const base = Prisma.sql`
      SELECT l.lot_id, l.lot_no, l.lot_type_code, l.status_code, i.item_id, i.item_code, i.item_name,
             l.initial_qty AS qty,
             CASE WHEN l.lot_type_code = 'MATERIAL' THEN ${materialLotLabelQtySql('l')} ELSE l.initial_qty + ${lotAdjustedQtySql('l')} END AS label_qty,
             ${labelQtyChangedSql('l', LABEL_TYPE_SQL)} AS label_qty_changed, u.uom_code, r.registration_no, r.manufactured_on, r.posted_at,
             COALESCE(w.warehouse_name || ' / ' || lc.location_code, tp.process_name) AS place,
             x.issue_count, x.last_issue_seq, x.last_outcome, x.last_issued_at
        FROM trace.lot l
        JOIN inventory.stock_direct_registration r ON r.stock_direct_registration_id = l.source_id
        JOIN mdm.item i ON i.item_id = l.item_id
        JOIN mdm.uom u ON u.uom_id = l.uom_id
        LEFT JOIN mdm.warehouse w ON w.warehouse_id = r.warehouse_id
        LEFT JOIN mdm.location lc ON lc.location_id = r.location_id
        LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = r.target_routing_operation_id
        LEFT JOIN mdm.process tp ON tp.process_id = ro.process_id
        LEFT JOIN LATERAL (
          SELECT COUNT(*) OVER () AS issue_count, d.issue_seq AS last_issue_seq,
                 d.print_outcome_code AS last_outcome, d.issued_at AS last_issued_at
            FROM app.document_issue_log d
           WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id
             AND d.document_type_code = ${LABEL_TYPE_SQL}
           ORDER BY d.issued_at DESC, d.document_issue_log_id DESC LIMIT 1
        ) x ON true
       WHERE l.source_type_code = ${STOCK_DIRECT_REGISTRATION_SOURCE} AND l.plant_id = ${BigInt(query.plantId)}
         ${lotNo ? Prisma.sql`AND l.lot_no ILIKE ${`%${lotNo.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}` : Prisma.empty}`;
    const order = state === 'UNPRINTED' ? Prisma.sql`posted_at ASC, lot_id ASC` : Prisma.sql`last_issued_at DESC, lot_id DESC`;
    const [rows, [counts]] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`
        SELECT * FROM (${base}) b WHERE ${where} ORDER BY ${order} LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint; unprinted: bigint }[]>`
        SELECT COUNT(*) FILTER (WHERE ${where}) AS total, COUNT(*) FILTER (WHERE ${unprinted}) AS unprinted FROM (${base}) b`,
    ]);
    return { ...pagedResponse(rows.map(view), Number(counts.total), page), unprintedCount: Number(counts.unprinted) };
  }
}

function view(row: Row): DirectRegistrationLotView {
  return {
    lotId: Number(row.lot_id),
    lotNo: row.lot_no,
    lotTypeCode: row.lot_type_code,
    statusCode: row.status_code,
    documentTypeCode: row.lot_type_code === 'MATERIAL' ? 'MATERIAL_LOT_LABEL' : 'PRODUCTION_LOT_LABEL',
    item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name },
    qty: Number(row.qty),
    labelQty: Number(row.label_qty),
    labelQtyChanged: row.label_qty_changed,
    uomCode: row.uom_code,
    registrationNo: row.registration_no,
    manufacturedOn: row.manufactured_on?.toISOString().slice(0, 10) ?? null,
    place: row.place,
    postedAt: row.posted_at.toISOString(),
    labelIssue: row.issue_count === null || row.last_issued_at === null ? null : {
      issueCount: Number(row.issue_count),
      lastIssueSeq: row.last_issue_seq ?? 0,
      lastPrintOutcomeCode: row.last_outcome,
      lastIssuedAt: row.last_issued_at.toISOString(),
    },
  };
}

function labelState(value: string | undefined): LabelState {
  if (value === undefined) return 'UNPRINTED';
  if ((LABEL_STATES as readonly string[]).includes(value)) return value as LabelState;
  throw new ContractException(HttpStatus.BAD_REQUEST, [field('labelState', ERROR_CODE.INVALID, 'UNPRINTED·PRINTED 중 하나입니다.')]);
}
