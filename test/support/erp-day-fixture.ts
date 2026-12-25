import { randomUUID } from 'node:crypto';

import { InventoryPostingService, PostingEndpoint } from '../../src/core/inventory-posting';
import { OutboxService } from '../../src/core/outbox';
import { ErpSendRunner } from '../../src/integration/erp/erp-send.runner';
import { DayCollector } from '../../src/integration/erp/day/day-collector';
import { OutboundBuilder } from '../../src/integration/erp/outbound-builder';
import { RCV_TABLES } from '../../src/integration/erp/rcv-tables';
import { RelayInsert, RelayReply } from '../../src/integration/erp/relay-client';
import { otherIssueBuilder } from '../../src/integration/erp/send/other-issue.send';
import { SyncLease } from '../../src/integration/erp/sync-lease';
import { PrismaService } from '../../src/prisma/prisma.service';

/** 가짜 중계 DB — 넣은 행을 차례로 모은다. */
export class DayRelay {
  readonly sent: RelayInsert[] = [];
  /** 넣다가 끊긴다. */
  down?: Error;
  reply?: RelayReply;
  updated = 0;
  private nextId = 1;

  async insertRows(rows: readonly RelayInsert[]): Promise<number[]> {
    if (this.down !== undefined) throw this.down;
    this.sent.push(...rows);
    return rows.map(() => this.nextId++);
  }

  async updateRows(rows: readonly RelayInsert[]): Promise<number[]> {
    this.updated += rows.length;
    return rows.map(() => 1);
  }

  async replies(table: { keyColumns: readonly string[] }, rows: readonly Record<string, unknown>[]): Promise<Map<string, RelayReply>> {
    const { reply } = this;
    return new Map(reply === undefined ? [] : rows.map((row) => [table.keyColumns.map((column) => String(row[column])).join('|'), reply]));
  }

  lastIfSeq = async (): Promise<number> => 0;
  documentExists = async (): Promise<boolean> => false;
  close = async (): Promise<void> => undefined;
}

/** ERP 하루 묶음 시험의 공장 · 창고 · 품목. 날짜를 옛날로 잡아 같은 DB 의 다른 시험 메시지를 묶지 않는다. */
export class ErpDayFixture {
  readonly prisma = new PrismaService();
  readonly outbox = new OutboxService();
  readonly relay = new DayRelay();
  readonly posting = new InventoryPostingService(this.outbox);
  readonly lease: SyncLease;
  readonly plants: bigint[] = [];
  private seq = 0;
  private uomId = 0n;
  private adjustmentId = 0n;

  /** 코드 앞에 붙는 말. 실제 중계 표에 넣는 시험은 칸 길이(공장 4 · 창고 7)에 맞게 짧게 준다. */
  constructor(readonly run = `D${randomUUID().slice(0, 5).toUpperCase()}`) {
    this.lease = new SyncLease(this.prisma, `e2e-${run}`);
  }

  async setup(): Promise<void> {
    await this.prisma.$connect();
    this.uomId = (await this.prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    this.adjustmentId = (await this.prisma.inventory_adjustment.create({
      data: { inventory_adjustment_no: `${this.run}-ADJ`, reason_code: 'TRANSPORT_DAMAGE', status_code: 'POSTED' },
    })).inventory_adjustment_id;
  }

  /** 야간조가 있으면 그 끝 시각(`HH:MM`)에 하루를 닫는다. */
  async plant(suffix: string, nightEnd?: string): Promise<bigint> {
    const unit = await this.prisma.business_unit.findFirstOrThrow({ orderBy: { business_unit_id: 'asc' } });
    const { plant_id: plantId } = await this.prisma.plant.create({
      data: {
        plant_code: `${this.run}${suffix}`, plant_name: '하루 묶음', legal_entity_id: unit.legal_entity_id, business_unit_id: unit.business_unit_id,
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    this.plants.push(plantId);
    if (nightEnd !== undefined) {
      const at = (time: string) => new Date(`1970-01-01T${time}:00.000Z`);
      await this.prisma.shift.create({
        data: { plant_id: plantId, shift_code: 'N', shift_name: '야간', start_time: at('20:00'), end_time: at(nightEnd), crosses_midnight: true },
      });
    }
    return plantId;
  }

  async warehouse(plantId: bigint, code: string, type = 'MATERIAL'): Promise<PostingEndpoint> {
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId } });
    const warehouse = await this.prisma.warehouse.create({
      data: {
        plant_id: plantId, business_unit_id: plant.business_unit_id as bigint, warehouse_code: `${this.run}${code}`, warehouse_name: code,
        warehouse_type_code: type, management_level_code: 'LOCATION',
        location: { create: { location_code: `${this.run}${code}-L`, location_name: code, location_type_code: 'BIN' } },
      },
      include: { location: true },
    });
    return {
      warehouseId: Number(warehouse.warehouse_id), locationId: Number(warehouse.location[0].location_id), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
    };
  }

  /** 창고마다 재고를 넉넉히 둔 품목. */
  async item(code: string, stockAt: readonly PostingEndpoint[]): Promise<bigint> {
    const { item_id: itemId } = await this.prisma.item.create({
      data: { item_code: `${this.run}${code}`, item_name: code, item_type_code: 'RAW_MATERIAL', base_uom_id: this.uomId },
    });
    for (const to of stockAt) await this.post('GOODS_RECEIPT', itemId, { to }, 1000);
    return itemId;
  }

  async post(type: string, itemId: bigint, ends: { from?: PostingEndpoint; to?: PostingEndpoint }, qty: number): Promise<bigint> {
    this.seq += 1;
    const no = `${this.run}-${this.seq}`;
    const warehouse = await this.prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: (ends.from ?? ends.to)?.warehouseId } });
    const { inventoryTransactionId } = await this.prisma.$transaction((tx) => this.posting.post(tx, {
      businessDate: '2026-11-05', occurredAt: new Date('2026-11-05T02:00:00.000Z'), transactionTypeCode: type, transactionNo: no, statusCode: 'POSTED',
      plantId: Number(warehouse.plant_id), sourceDocumentTypeCode: type, sourceDocumentId: Number(this.adjustmentId), idempotencyKey: no,
      lines: [{ itemId: Number(itemId), qty, uomId: Number(this.uomId), ownershipTypeCode: 'OWNED', ...ends }],
    }));
    return inventoryTransactionId;
  }

  /** `at` 에 한 재고 조정 감소. 돌려주는 것은 원장 id 다. */
  async adjust(itemId: bigint, from: PostingEndpoint, qty: number, at: string): Promise<bigint> {
    const ledgerId = await this.post('INVENTORY_ADJUSTMENT', itemId, { from }, qty);
    await this.madeAt(ledgerId, at);
    return ledgerId;
  }

  async reverse(ledgerId: bigint, at: string): Promise<bigint> {
    const { inventoryTransactionId } = await this.prisma.$transaction((tx) => this.posting.reverse(tx, {
      inventoryTransactionId: ledgerId, businessDate: '2026-11-05', occurredAt: new Date('2026-11-05T03:00:00.000Z'),
    }));
    await this.madeAt(inventoryTransactionId, at);
    return inventoryTransactionId;
  }

  /** 송신이 생긴 시각을 공장 현지 시각(`YYYY-MM-DDTHH:MM:SS`)으로 옮긴다. */
  async madeAt(ledgerId: bigint, at: string): Promise<void> {
    await this.prisma.integration_message.updateMany({
      where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: ledgerId }, data: { created_at: new Date(`${at}+07:00`), available_at: new Date(`${at}+07:00`) },
    });
  }

  messageOf(ledgerId: bigint) {
    return this.prisma.integration_message.findFirstOrThrow({ where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: ledgerId } });
  }

  collector(builders: readonly OutboundBuilder[] = [otherIssueBuilder(this.prisma)]): DayCollector {
    return new DayCollector(this.prisma, this.outbox, builders);
  }

  /** `alone` 은 묶지 않고 낱개로 보내는 것이다. */
  runner(builders: readonly OutboundBuilder[] = [otherIssueBuilder(this.prisma)], alone: readonly OutboundBuilder[] = []): ErpSendRunner {
    return new ErpSendRunner(true, this.prisma, this.lease, this.relay as never, [...builders, ...alone], RCV_TABLES, async () => 0, undefined, this.collector(builders));
  }

  /** 이 시험 공장의 묶음을 만든 순서로 — 날짜 · 회차 · 전표 값 · 품목마다 합. */
  async documents() {
    const rows = await this.prisma.erp_day_document.findMany({
      where: { plant_id: { in: this.plants } }, include: { erp_day_document_line: true }, orderBy: { erp_day_document_id: 'asc' },
    });
    return rows.map((row) => ({
      id: row.erp_day_document_id, plantId: row.plant_id, sendDate: row.send_date.toISOString().slice(0, 10), round: row.round_no,
      values: row.document_values as Record<string, unknown>,
      lines: row.erp_day_document_line.map((line) => [line.item_code.slice(this.run.length), line.qty.toNumber()]),
    }));
  }

  async cleanup(): Promise<void> {
    const documents = await this.prisma.erp_day_document.findMany({ where: { plant_id: { in: this.plants } }, select: { erp_day_document_id: true } });
    const ledgers = await this.prisma.inventory_transaction.findMany({ where: { plant_id: { in: this.plants } }, select: { inventory_transaction_id: true } });
    const message = {
      OR: [
        { target_type_code: 'ERP_DAY_DOCUMENT', target_id: { in: documents.map((row) => row.erp_day_document_id) } },
        { target_type_code: 'INVENTORY_TRANSACTION', target_id: { in: ledgers.map((row) => row.inventory_transaction_id) } },
      ],
    };
    await this.prisma.erp_outbound_row.deleteMany({ where: { integration_message: message, cancels_row_id: { not: null } } });
    await this.prisma.erp_outbound_row.deleteMany({ where: { integration_message: message } });
    await this.prisma.erp_day_document_line.deleteMany({ where: { erp_day_document: { plant_id: { in: this.plants } } } });
    await this.prisma.erp_day_document.deleteMany({ where: { plant_id: { in: this.plants } } });
    await this.prisma.integration_message.deleteMany({ where: message });
    await this.prisma.shift.deleteMany({ where: { plant_id: { in: this.plants } } });
    await this.prisma.erp_plant_setting.deleteMany({ where: { plant_id: { in: this.plants } } });
    await this.prisma.inventory_adjustment.deleteMany({ where: { inventory_adjustment_id: this.adjustmentId } });
    await this.lease.release();
    // 원장은 지울 수 없어(트리거) 원장이 가리키는 기준정보도 남긴다.
    await this.prisma.$disconnect();
  }
}
