import { Injectable, Logger } from '@nestjs/common';
import { integration_message } from '@prisma/client';

import { IF_MAT_MOVE, IF_OTHER_ISSUE, IF_WO_CLOSE } from '../../core/outbox';
import { PrismaService } from '../../prisma/prisma.service';
import { DAY_DOCUMENT_TARGET, dayDocumentRows, rowValues } from '../erp/day/day-document';
import { dayTableNamed } from '../erp/day/day-tables';
import { OutboundBuilder, OutboundMessage } from '../erp/outbound-builder';
import { RelayValues, RowDraft } from '../erp/outbound-rows';
import { MOVE_DAY_TARGET } from '../erp/move-day/move-day-close';
import { MAT_MOVE, OTHER_ISSUE, PROD_RSLT } from '../erp/rcv-tables';
import { matMoveBuilder } from '../erp/send/mat-move.send';
import { otherIssueBuilder } from '../erp/send/other-issue.send';
import { AwaitingProductionReceipt } from '../erp/send/produced-stock';
import { productionReceiptBuilder } from '../erp/send/production-receipt.send';

/** 계약 `SendContentLine` — ERP 로 보내는 자재 한 줄. 수량은 품목 기본단위다. */
export interface SendContentLine {
  itemCode: string;
  itemName: string | null;
  qty: number;
  uomCode: string | null;
  storageLocationCode: string;
  /** 받은 창고 — 이동 하루 합산에만 있다(사용자 결정 2026-12-21). 자재 소모는 null. */
  toStorageLocationCode: string | null;
}

/** 계약 `SendContentSummary`. */
export interface SendContentSummary {
  stateCode: 'SENT' | 'READY' | 'NOTHING' | 'BLOCKED';
  blockedReason: string | null;
  isCancellation: boolean;
  erpOrderNo: string | null;
  itemCode: string | null;
  itemName: string | null;
  goodQty: number | null;
  defectQty: number | null;
  movementTypeCode: string | null;
  storageLocationCodes: string[];
  reportDate: string | null;
  lineCount: number;
}

export interface SendContent extends SendContentSummary {
  lines: SendContentLine[];
}

interface Rows {
  /** 업무 칸 값. 취소 행도 처음 넣은 값 그대로다. */
  values: RelayValues[];
  /** 행마다 취소 행인지 — 이동 하루 합산은 한 메시지에 취소 행과 고친 합계가 함께 있다. */
  cancels: boolean[];
  tableName: string | null;
  blockedReason: string | null;
}

/** 아직 안 끝난 메시지만 지금 자료로 만들어 본다 — 끝난 메시지에 적힌 행이 없으면 보낼 것이 없던 것이다. */
const OPEN_STATUSES = ['PENDING', 'PROCESSING', 'FAILED'];
const UNKNOWN_FAILURE = '보낼 내용을 만들지 못했습니다. 잠시 뒤 다시 조회하세요.';

/**
 * ERP 로 보내는 내용(사용자 결정 2026-12-17 · OA FS-540 시험) — 실행기와 같은 바꾸개로 만들어 보기만 한다. 그래서 보내기를
 * 끈 서버(`ERP_SEND_ENABLED=false`)에서도 보인다. 중계 행을 이미 적었으면 그 값이 ERP 로 가므로 다시 만들지 않는다.
 * 하루 묶음에 합쳐진 낱개는 묶을 때 정한 자기 몫이다. 생산입고 · 자재 소모(기타출고) · 이동 하루 합산만이다 — 구매입고 바꾸개는 통관번호를 ERP 에 묻는다.
 */
@Injectable()
export class SendContentService {
  private readonly logger = new Logger(SendContentService.name);
  private readonly builders: ReadonlyMap<string, OutboundBuilder>;

  constructor(private readonly prisma: PrismaService) {
    this.builders = new Map([
      [IF_WO_CLOSE, productionReceiptBuilder(prisma)], [IF_OTHER_ISSUE, otherIssueBuilder(prisma)], [IF_MAT_MOVE, matMoveBuilder(prisma)],
    ]);
  }

  /** 재고이동은 하루 합산만이다 — 원장 거래 하나씩 보내는 이동은 화면이 다루지 않는다(사용자 결정 2026-12-21). */
  supports(message: Pick<integration_message, 'interface_code' | 'target_type_code'>): boolean {
    if (message.interface_code === IF_MAT_MOVE) return [MOVE_DAY_TARGET, DAY_DOCUMENT_TARGET].includes(message.target_type_code);
    return this.builders.has(message.interface_code);
  }

  /** 다루지 않는 인터페이스의 메시지는 맵에 없다. */
  async of(messages: readonly integration_message[]): Promise<Map<bigint, SendContent>> {
    const targets = messages.filter((message) => this.supports(message));
    const stored = new Map([...(await this.mergedRows(targets)), ...(await this.storedRows(targets))]);
    const contents = new Map<bigint, SendContent>();
    // 하나씩 만든다 — 자재 소모 하나가 자재 수백 줄이라 한꺼번에 만들면 화면 조회가 DB 연결을 다 쓴다.
    for (const message of targets) {
      const rows = stored.get(message.integration_message_id) ?? (await this.built(message));
      contents.set(message.integration_message_id, await this.view(message, rows));
    }
    return contents;
  }

  private async storedRows(messages: readonly integration_message[]): Promise<Map<bigint, Rows>> {
    const rows = await this.prisma.erp_outbound_row.findMany({
      where: { integration_message_id: { in: messages.map((message) => message.integration_message_id) } },
      orderBy: { erp_outbound_row_id: 'asc' },
    });
    const byMessage = new Map<bigint, Rows>();
    for (const row of rows) {
      const seen = byMessage.get(row.integration_message_id) ?? { values: [], cancels: [], tableName: row.relay_table_name, blockedReason: null };
      seen.values.push(row.row_values as RelayValues);
      seen.cancels.push(row.cancels_row_id !== null);
      byMessage.set(row.integration_message_id, seen);
    }
    return byMessage;
  }

  /** 하루 묶음에 합쳐진 낱개의 몫(사용자 결정 2026-12-25) — 중계 행은 묶음에 적힌다. 앞 묶음에서 뺀 몫은 취소다. */
  private async mergedRows(messages: readonly integration_message[]): Promise<Map<bigint, Rows>> {
    const lines = await this.prisma.erp_day_document_line.findMany({
      where: { source_message_id: { in: messages.map((message) => message.integration_message_id) } },
      include: { erp_day_document: true }, orderBy: { erp_day_document_line_id: 'asc' },
    });
    const byMessage = new Map<bigint, Rows>();
    for (const { source_message_id: id, erp_day_document: document, item_code: itemCode, qty } of lines) {
      const seen = byMessage.get(id) ?? { values: [], cancels: [], tableName: document.relay_table_name, blockedReason: null };
      seen.values.push(rowValues(dayTableNamed(document.relay_table_name), document, itemCode, qty.abs()));
      seen.cancels.push(qty.isNegative());
      byMessage.set(id, seen);
    }
    return byMessage;
  }

  private async built(message: integration_message): Promise<Rows> {
    const nothing: Rows = { values: [], cancels: [], tableName: null, blockedReason: null };
    const builder = this.builders.get(message.interface_code);
    if (builder === undefined || !OPEN_STATUSES.includes(message.status_code)) return nothing;
    try {
      const drafts = await this.drafts(builder, {
        id: message.integration_message_id, interfaceCode: message.interface_code, targetTypeCode: message.target_type_code,
        targetId: message.target_id, payload: message.payload,
      });
      if (drafts.length === 0) return nothing;
      return {
        values: drafts.map((draft) => draft.cancels?.values ?? draft.values), cancels: drafts.map((draft) => draft.cancels !== undefined),
        tableName: drafts[0].table.name, blockedReason: null,
      };
    } catch (error) {
      // 바꾸개가 스스로 던진 사유만 그대로 보인다 — DB 오류 원문에는 질의가 섞인다.
      if (error instanceof AwaitingProductionReceipt || (error instanceof Error && error.constructor === Error)) return { ...nothing, blockedReason: error.message };
      this.logger.error(`연계 메시지 ${message.integration_message_id} 의 보낼 내용을 만들지 못했다`, error instanceof Error ? error.stack : error);
      return { ...nothing, blockedReason: UNKNOWN_FAILURE };
    }
  }

  private drafts(builder: OutboundBuilder, message: OutboundMessage): Promise<RowDraft[]> {
    return message.targetTypeCode === DAY_DOCUMENT_TARGET ? dayDocumentRows(this.prisma, message) : builder.build(message);
  }

  private async view(message: integration_message, rows: Rows): Promise<SendContent> {
    const { values } = rows;
    const first = values.at(0);
    const isReceipt = rows.tableName === PROD_RSLT.name;
    const erpOrderNo = textOf(first?.PRODT_ORDER_NO) ?? (first === undefined ? await this.targetOrderNo(message) : null);
    // 생산입고 행에는 품목과 입고 창고 칸이 없다 — ERP 가 W/O 번호로 안다. 받은 ERP W/O 에서 읽어 보여 준다.
    const order = message.interface_code === IF_WO_CLOSE && erpOrderNo !== null ? await this.order(erpOrderNo) : null;
    const lines = rows.tableName === OTHER_ISSUE.name || rows.tableName === MAT_MOVE.name ? await this.lines(shownLines(rows)) : [];
    const reported = (type: 'G' | 'B'): number | null => {
      const rows = isReceipt ? values.filter((row) => row.REPORT_TYPE === type) : [];
      return rows.length === 0 ? null : rows.reduce((sum, row) => sum + Number(row.PROD_QTY_IN_BASE_UNIT), 0);
    };
    return {
      stateCode: stateOf(message, rows),
      blockedReason: rows.blockedReason,
      isCancellation: rows.cancels.length > 0 && rows.cancels.every(Boolean),
      erpOrderNo,
      itemCode: order?.item.item_code ?? null,
      itemName: order?.item.item_name ?? null,
      goodQty: reported('G'),
      defectQty: reported('B'),
      movementTypeCode: textOf(first?.ERP_MOV_TYPE),
      storageLocationCodes: order === null
        ? [...new Set(lines.map((line) => line.storageLocationCode))]
        : order.erp_storage_location_code === null ? [] : [order.erp_storage_location_code],
      reportDate: textOf(first?.REPORT_DT ?? first?.ISSUE_DT ?? first?.MOVE_DT)?.slice(0, 10) ?? null,
      lineCount: lines.length,
      lines,
    };
  }

  private async lines(values: readonly RelayValues[]): Promise<SendContentLine[]> {
    const items = await this.prisma.item.findMany({
      where: { item_code: { in: [...new Set(values.map((row) => String(row.ITEM_CD)))] } },
      select: { item_code: true, item_name: true, uom: { select: { uom_code: true } } },
    });
    const itemOf = new Map(items.map((item) => [item.item_code, item]));
    return values.map((row) => {
      const itemCode = String(row.ITEM_CD);
      const item = itemOf.get(itemCode);
      return {
        itemCode, itemName: item?.item_name ?? null, qty: Number(row.ISSUE_QTY ?? row.MOVE_QTY), uomCode: item?.uom.uom_code ?? null,
        storageLocationCode: String(row.SL_CD ?? row.FROM_SL_CD),
        toStorageLocationCode: textOf(row.TO_SL_CD),
      };
    });
  }

  private order(erpOrderNo: string) {
    return this.prisma.production_order.findFirst({
      where: { erp_order_no: erpOrderNo },
      select: { erp_storage_location_code: true, item: { select: { item_code: true, item_name: true } } },
      // MES 가 만든 W/O 에 이은 ERP W/O 는 같은 번호가 두 행이다 — ERP 가 보낸 행이 먼저다.
      orderBy: [{ is_mes_internal: 'asc' }, { production_order_id: 'asc' }],
    });
  }

  /** 만들지 못한 건도 어느 ERP W/O 것인지는 보인다. */
  private async targetOrderNo(message: integration_message): Promise<string | null> {
    if (message.target_type_code !== 'WORK_ORDER') return null;
    const workOrder = await this.prisma.work_order.findUnique({
      where: { work_order_id: message.target_id },
      select: { production_plan: { select: { production_order: { select: { erp_order_no: true } } } } },
    });
    return workOrder?.production_plan?.production_order.erp_order_no ?? null;
  }
}

/**
 * 화면에 보일 줄 — 이동 하루 합산의 다음 회차는 바뀐 품목의 앞 회차 행을 취소하고 고친 하루 합계를 다시 보낸다. 줄은 고친 합계다.
 * 취소만 있는 회차(그 날 그 품목이 0 이 됐다)는 취소한 줄을 보인다(`isCancellation`).
 */
function shownLines(rows: Rows): RelayValues[] {
  const kept = rows.values.filter((_, index) => !rows.cancels[index]);
  return kept.length > 0 ? kept : rows.values;
}

function stateOf(message: integration_message, rows: Rows): SendContentSummary['stateCode'] {
  if (rows.blockedReason !== null) return 'BLOCKED';
  if (rows.values.length === 0) return 'NOTHING';
  return message.status_code === 'DONE' ? 'SENT' : 'READY';
}

function textOf(value: RelayValues[string] | undefined): string | null {
  return value === undefined || value === null || value === '' ? null : String(value);
}
