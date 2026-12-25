import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { IF_WO_CLOSE, OUTBOX_PENDING, OutboxService } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { OutboundBuilder } from '../outbound-builder';
import { OutboundRows, RelayValues, RowDraft } from '../outbound-rows';
import { AwaitingProductionReceipt } from '../send/produced-stock';
import { sendSwitchedOff } from '../switched-off';
import { DAY_DOCUMENT_TARGET, dayMessageKey } from './day-document';
import { DaySource, dueSources, sharesOfReversed } from './day-sources';
import { dayTableNamed, documentKeyOf, remarkOf } from './day-tables';
import { inMoveOrder } from './move-order';
import { PlantDay, plantDays, sendDateOf } from './plant-days';

/** 낱개 송신 하나가 한 전표에 보태는 몫. 보낸 뒤 취소한 몫은 음수다. */
interface Share {
  sourceId: bigint;
  interfaceCode: string;
  plantId: bigint;
  sendDate: string;
  tableName: string;
  documentKey: string;
  documentValues: RelayValues;
  documentNo: string | null;
  itemCode: string;
  qty: Prisma.Decimal;
}

const STORE_TRANSACTION = { timeout: 60_000, maxWait: 5_000 };

/**
 * ERP 하루 묶음(사용자 결정 2026-12-25) — 하루가 닫히면 그 하루의 낱개 송신을 전표마다 한 장(`erp_day_document`)으로 합쳐 송신에 넣는다.
 * 낱개는 바꾸개로 바꿔 보고, 바꾸지 못한 것만 실패로 남긴다 — 나머지는 나가고 재처리하면 그 날짜의 다음 회차로 더 나간다.
 * 회차마다 부른다: 마감 뒤에야 저장된 낱개도 다음 회차에 들어간다. 묶은 낱개는 대기로 두었다가 묶음을 따라 바뀐다(`follow`).
 */
export class DayCollector {
  private readonly logger = new Logger(DayCollector.name);
  private readonly builders: ReadonlyMap<string, OutboundBuilder>;
  /** 하루 묶음으로 보내는 인터페이스. */
  readonly interfaceCodes: readonly string[];

  constructor(private readonly prisma: PrismaService, private readonly outbox: OutboxService, builders: readonly OutboundBuilder[]) {
    this.builders = new Map(builders.map((builder) => [builder.interfaceCode, builder]));
    this.interfaceCodes = [...this.builders.keys()];
  }

  /** 묶을 차례인 낱개를 묶고 만든 전표 수를 돌려준다. `beat` 는 낱개마다 부른다 — 오래 걸려도 리스를 잃지 않는다. */
  async collect(now: Date, beat: () => Promise<void>): Promise<number> {
    const off = await sendSwitchedOff(this.prisma);
    const days = await plantDays(this.prisma, now);
    const codes = this.interfaceCodes.filter((code) => !off.interfaceCodes.includes(code));
    const round = { days, plantsOff: off.plantCodes, now, beat };
    // 만든 제품의 이동 · 폐기는 그 생산입고가 묶인 뒤에야 보낸다(`produced-stock.ts`) — 생산입고부터 묶는다.
    return (await this.collectOnly(codes.filter((code) => code === IF_WO_CLOSE), round)) +
      (await this.collectOnly(codes.filter((code) => code !== IF_WO_CLOSE), round));
  }

  private async collectOnly(
    interfaceCodes: readonly string[], { days, plantsOff, now, beat }: { days: Map<bigint, PlantDay>; plantsOff: readonly string[]; now: Date; beat: () => Promise<void> },
  ): Promise<number> {
    const sources = await dueSources(this.prisma, interfaceCodes, days);
    const held: { id: bigint; plantCode: string }[] = [];
    const nothing: bigint[] = [];
    const shares: Share[] = [];
    for (const source of sources) {
      const day = source.plantId === null ? undefined : days.get(source.plantId);
      if (day !== undefined && plantsOff.includes(day.plantCode)) {
        held.push({ id: source.id, plantCode: day.plantCode });
        continue;
      }
      await beat();
      try {
        const made = await this.sharesOf(source, day);
        if (made === 'alone') continue;
        if (made.length === 0) nothing.push(source.id);
        shares.push(...made);
      } catch (error) {
        if (error instanceof AwaitingProductionReceipt) continue;
        await this.fail(source, error);
      }
    }
    await beat();
    const count = await this.store(shares, now);
    await this.prisma.integration_message.updateMany({
      where: { integration_message_id: { in: nothing }, status_code: MESSAGE_STATUS.PENDING },
      data: { status_code: MESSAGE_STATUS.DONE, completed_at: new Date(), last_error_message: null, held_plant_codes: [] },
    });
    for (const plantCode of new Set(held.map((row) => row.plantCode))) {
      await this.prisma.integration_message.updateMany({
        where: {
          integration_message_id: { in: held.filter((row) => row.plantCode === plantCode).map((row) => row.id) },
          status_code: MESSAGE_STATUS.PENDING, NOT: { held_plant_codes: { equals: [plantCode] } },
        },
        data: { held_plant_codes: [plantCode] },
      });
    }
    return count;
  }

  /** 낱개를 묶음 상태에 맞춘다 — 든 묶음이 모두 나갔으면 처리중, ERP 가 모두 반영했으면 완료. 묶음이 실패하면 낱개는 그대로다. */
  async follow(): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE integration.integration_message s
         SET status_code = CASE WHEN d.done THEN ${MESSAGE_STATUS.DONE} ELSE ${MESSAGE_STATUS.PROCESSING} END,
             sent_at = d.sent_at, completed_at = CASE WHEN d.done THEN clock_timestamp() END, last_error_message = NULL, held_plant_codes = '{}'
        FROM (
          SELECT l.source_message_id, bool_and(m.status_code = ${MESSAGE_STATUS.DONE}) AS done, max(m.sent_at) AS sent_at,
                 bool_and(m.status_code = ${MESSAGE_STATUS.DONE} OR m.sent_at IS NOT NULL) AS sent
            FROM integration.integration_message p
            JOIN integration.erp_day_document_line l ON l.source_message_id = p.integration_message_id
            JOIN integration.integration_message m ON m.target_type_code = ${DAY_DOCUMENT_TARGET} AND m.target_id = l.erp_day_document_id
           WHERE p.interface_code = ANY(${this.interfaceCodes}::varchar[]) AND p.status_code IN (${MESSAGE_STATUS.PENDING}, ${MESSAGE_STATUS.PROCESSING})
           GROUP BY l.source_message_id) d
       WHERE s.integration_message_id = d.source_message_id AND d.sent AND (d.done OR s.status_code = ${MESSAGE_STATUS.PENDING})`;
  }

  /** 낱개 하나의 몫. `alone` 은 묶기 전 방식으로 나간 것의 취소라 그 행만 취소하게 적어 둔 것이다 — 실행기가 그대로 보낸다. */
  private async sharesOf(source: DaySource, day: PlantDay | undefined): Promise<Share[] | 'alone'> {
    const drafts = await (this.builders.get(source.interfaceCode) as OutboundBuilder).build(source);
    const cancels = drafts.filter((draft) => draft.cancels !== undefined);
    if (cancels.length > 0) {
      await new OutboundRows(this.prisma).reserve(source.id, cancels, () => 0);
      return 'alone';
    }
    const undone = (await sharesOfReversed(this.prisma, source)).map((share): Share => ({
      ...share, qty: share.qty.negated(), sourceId: source.id, interfaceCode: source.interfaceCode, documentNo: null,
    }));
    if (drafts.length === 0) return undone;
    if (day === undefined) throw new Error('어느 공장의 일인지 알 수 없어 하루 묶음에 넣지 못했다');
    return [...undone, ...drafts.map((draft) => {
      const at = draft.notBefore !== undefined && draft.notBefore > source.createdAt ? draft.notBefore : source.createdAt;
      return shareOf(source, day.plantId, sendDateOf(at, day), draft);
    })];
  }

  /** 한 트랜잭션에 모두 적는다 — 낱개 하나가 여러 전표에 나뉘어 들 수 있어, 일부만 적히면 나머지 몫이 사라진다. */
  private async store(shares: readonly Share[], now: Date): Promise<number> {
    if (shares.length === 0) return 0;
    const ordered = documentsOf(shares);
    await this.prisma.$transaction(async (tx) => {
      for (const rows of ordered) await this.storeDocument(tx, rows, now);
    }, STORE_TRANSACTION);
    return ordered.length;
  }

  private async storeDocument(tx: Prisma.TransactionClient, shares: readonly Share[], now: Date): Promise<void> {
    const [first] = shares;
    const lines = new Map<string, { source_message_id: bigint; item_code: string; qty: Prisma.Decimal }>();
    for (const { sourceId, itemCode, qty } of shares) {
      const key = `${sourceId}|${itemCode}`;
      lines.set(key, { source_message_id: sourceId, item_code: itemCode, qty: (lines.get(key)?.qty ?? new Prisma.Decimal(0)).plus(qty) });
    }
    const where = {
      plant_id: first.plantId, send_date: new Date(first.sendDate), relay_table_name: first.tableName, document_key: first.documentKey,
    };
    const last = await tx.erp_day_document.aggregate({ where, _max: { round_no: true } });
    const { erp_day_document_id: id } = await tx.erp_day_document.create({
      data: { ...where, document_values: valuesOf(shares), round_no: (last._max.round_no ?? 0) + 1 }, select: { erp_day_document_id: true },
    });
    await tx.erp_day_document_line.createMany({ data: [...lines.values()].map((line) => ({ ...line, erp_day_document_id: id })) });
    await this.outbox.enqueue(tx, {
      interfaceCode: first.interfaceCode, messageKey: dayMessageKey(first.interfaceCode, id), targetTypeCode: DAY_DOCUMENT_TARGET, targetId: id, payload: {},
      // 묶은 회차에 바로 보낸다.
      availableAt: now,
    });
  }

  private async fail(source: DaySource, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(`ERP 하루 묶음에 넣지 못했다(메시지 ${source.id}) — ${message}`);
    await this.prisma.integration_message.updateMany({
      where: { integration_message_id: source.id, status_code: OUTBOX_PENDING },
      data: { status_code: MESSAGE_STATUS.FAILED, retry_count: { increment: 1 }, last_error_message: message },
    });
  }
}

/** 몫을 전표마다 모아 보낼 차례로 — 날짜, 표(생산입고 · 창고 이동 · 기타출고), 이동끼리는 거쳐 간 차례. */
function documentsOf(shares: readonly Share[]): Share[][] {
  const steps = new Map<string, Map<string, Share[]>>();
  for (const share of shares) {
    const step = `${share.sendDate}|${dayTableNamed(share.tableName).order}`;
    const documents = steps.get(step) ?? new Map<string, Share[]>();
    steps.set(step, documents);
    const key = `${share.plantId}|${share.documentKey}`;
    documents.set(key, [...(documents.get(key) ?? []), share]);
  }
  return [...steps].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, documents]) =>
    inMoveOrder([...documents.values()].map((rows) => ({ ...rows[0], rows, itemCodes: new Set(rows.map((row) => row.itemCode)) }))).map(({ rows }) => rows));
}

/** 낱개 행에서 묶음마다 달라지는 칸(품목 · 수량 · 전표번호)을 떼고 날짜를 묶음 날짜로 바꾼다. */
function shareOf(source: DaySource, plantId: bigint, sendDate: string, { table, values, itemCode }: RowDraft): Share {
  const day = dayTableNamed(table.name);
  const item = day.itemColumn === null ? itemCode : values[day.itemColumn];
  if (item === undefined || item === null) throw new Error(`${table.name} 행에 품목이 없다`);
  const own = new Set([...day.qtyColumns, day.itemColumn, day.documentNoColumn]);
  return {
    sourceId: source.id, interfaceCode: source.interfaceCode, plantId, sendDate, tableName: table.name, documentKey: documentKeyOf(day, values),
    documentValues: { ...Object.fromEntries(Object.entries(values).filter(([column]) => !own.has(column))), [day.dateColumn]: day.dateValue(sendDate) },
    documentNo: day.remark === null ? null : String(values[day.remark.column] ?? ''),
    itemCode: String(item),
    qty: new Prisma.Decimal(String(values[day.qtyColumns[0]])),
  };
}

/** 전표에 적을 칸 값. 비고는 새로 더하는 문서번호로 쓰고, 취소만 든 회차는 앞 전표의 비고 그대로다. */
function valuesOf(shares: readonly Share[]): RelayValues {
  const { remark, mixed = {} } = dayTableNamed(shares[0].tableName);
  const differs = ([column]: [string, unknown]) => shares.some(({ documentValues }) => documentValues[column] !== shares[0].documentValues[column]);
  const values = { ...shares[0].documentValues, ...Object.fromEntries(Object.entries(mixed).filter(differs)) };
  const documentNos = shares.flatMap(({ documentNo }) => (documentNo === null ? [] : [documentNo]));
  return remark === null || documentNos.length === 0 ? values : { ...values, [remark.column]: remarkOf(documentNos, remark.length) };
}
