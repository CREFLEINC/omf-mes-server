/** 입하·입고 취소 판정이 「그 뒤에 움직인 재고」로 세는 원장(사용자 결정 2026-12-20) — 고르는 규칙이 SQL 에 있어 실제 DB 로 본다. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { CancelEligibilityService } from '../src/logistics/document-progress/cancel-eligibility.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `CEL${randomUUID().slice(0, 6)}`;
const DAY = new Date('2026-05-04T00:00:00Z');

interface Place { warehouseId: bigint; locationId: bigint }
interface Move { source?: string; sourceId?: bigint; from?: Place; to?: Place; reverses?: bigint }

describe('취소 판정이 세는 원장 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let plantId: bigint;
  let here: Place;
  let there: Place;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('P');
    here = await fx.warehouse(plantId, 'HERE');
    there = await fx.warehouse(plantId, 'THERE');
  });

  afterAll(async () => {
    // 원장은 트리거가 지우기를 막는다 — 비우는 길뿐이다.
    await prisma.$executeRaw`TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`;
    await prisma.goods_receipt_line.deleteMany({ where: { goods_receipt: { plant_id: plantId } } });
    await prisma.goods_receipt.deleteMany({ where: { plant_id: plantId } });
    await prisma.inbound_receipt_line.deleteMany({ where: { inbound_receipt: { plant_id: plantId } } });
    await prisma.inbound_receipt.deleteMany({ where: { plant_id: plantId } });
    await prisma.partner.deleteMany({ where: { partner_code: { startsWith: PREFIX } } });
    await fx.cleanup();
    await app.close();
  });

  async function ledger(lotId: bigint, { source = 'GOODS_ISSUE', sourceId = 0n, from, to, reverses }: Move): Promise<bigint> {
    const no = `${PREFIX}-T${String(++seq)}`;
    const made = await prisma.inventory_transaction.create({ data: {
      business_date: DAY, transaction_no: no, transaction_type_code: source, plant_id: plantId, occurred_at: DAY, source_document_type_code: source,
      source_document_id: sourceId, status_code: 'POSTED', idempotency_key: no, reversal_of_transaction_id: reverses, reversal_of_business_date: reverses === undefined ? undefined : DAY,
      inventory_transaction_line: { create: {
        line_no: 1, item_id: fx.items.X, lot_id: lotId, qty: 1, uom_id: fx.ids.uom, ownership_type_code: 'OWNED',
        from_warehouse_id: from?.warehouseId, from_location_id: from?.locationId, to_warehouse_id: to?.warehouseId, to_location_id: to?.locationId,
      } },
    } });
    return made.inventory_transaction_id;
  }

  /** LOT 하나를 `here` 에 넣은 입고 — `before` 는 입고보다 앞선, `after` 는 뒤의 원장이다. */
  async function receipt(work: { before?: Move; reversed?: boolean; after?: (lotId: bigint) => Promise<unknown> }): Promise<bigint> {
    const lotId = await fx.stock(here, 'X', 10);
    const row = await prisma.goods_receipt.create({ data: {
      goods_receipt_no: `${PREFIX}-GR${String(++seq)}`, receipt_type_code: 'MATERIAL', plant_id: plantId, warehouse_id: here.warehouseId, receipt_datetime: DAY, status_code: 'POSTED',
      goods_receipt_line: { create: {
        line_no: 1, item_id: fx.items.X, lot_id: lotId, receipt_qty: 10, uom_id: fx.ids.uom, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE',
        destination_location_id: here.locationId,
      } },
    } });
    if (work.before) await ledger(lotId, work.before);
    const own = { source: 'GOODS_RECEIPT', sourceId: row.goods_receipt_id };
    const put = await ledger(lotId, { ...own, to: here });
    if (work.reversed) await ledger(lotId, { ...own, from: here, reverses: put });
    await work.after?.(lotId);
    return row.goods_receipt_id;
  }

  it('입고 — 넣은 자리에서 그 LOT 을 나중에 건드린 살아 있는 원장만 센다', async () => {
    const cases: [string, number, bigint][] = [
      ['꺼냄', 1, await receipt({ after: (lot) => ledger(lot, { from: here }) })],
      ['그 자리에 더 넣음', 1, await receipt({ after: (lot) => ledger(lot, { source: 'INVENTORY_ADJUSTMENT', to: here }) })],
      ['다른 자리', 0, await receipt({ after: (lot) => ledger(lot, { from: there }) })],
      ['입고보다 앞선 원장', 0, await receipt({ before: { from: here } })],
      ['같은 LOT 의 다른 입고', 0, await receipt({ after: (lot) => ledger(lot, { source: 'GOODS_RECEIPT', to: here }) })],
      ['되돌린 원장과 그 역행', 0, await receipt({ after: async (lot) => ledger(lot, { to: here, reverses: await ledger(lot, { from: here }) }) })],
      ['입고를 되돌린 뒤 움직임', 0, await receipt({ reversed: true, after: (lot) => ledger(lot, { from: here }) })],
    ];
    const judged = await app.get(CancelEligibilityService).evaluateMany(prisma, 'GOODS_RECEIPT', cases.map(([, , id]) => id));
    expect(cases.map(([name, , id]) => [name, judged.get(id)?.successorCount])).toEqual(cases.map(([name, count]) => [name, count]));
  });

  it('입하 — 그 입하가 만든 LOT 을 건드린 살아 있는 원장을 자리와 상관없이 전표마다 센다', async () => {
    const supplier = await prisma.partner.create({ data: { partner_code: `${PREFIX}-S`, partner_name: '공급사' } });
    const inbound = async (lots: bigint[]) => (await prisma.inbound_receipt.create({ data: {
      inbound_receipt_no: `${PREFIX}-IR${String(++seq)}`, supplier_id: supplier.partner_id, plant_id: plantId, receipt_datetime: DAY, status_code: 'REGISTERED',
      inbound_receipt_line: { create: lots.map((lot_id, index) => ({
        line_no: index + 1, item_id: fx.items.X, lot_id, received_qty: 10, uom_id: fx.ids.uom, supplier_lot_label_attached: false, inspection_required: false, status_code: 'REGISTERED',
      })) },
    } })).inbound_receipt_id;
    const [a, b, c] = [await fx.stock(here, 'X', 10), await fx.stock(here, 'X', 10), await fx.stock(here, 'X', 10)];
    const moved = await inbound([a, b]);
    const undone = await inbound([c]);
    await ledger(a, { to: here });
    await ledger(b, { from: there });
    await ledger(c, { to: here, reverses: await ledger(c, { from: here }) });
    const service = app.get(CancelEligibilityService);
    const judged = await service.evaluateMany(prisma, 'INBOUND_RECEIPT', [moved, undone]);
    expect([moved, undone].map((id) => judged.get(id)?.successorCount)).toEqual([2, 0]);
    const detail = await service.evaluate(prisma, 'INBOUND_RECEIPT', moved, { withSuccessorRows: true });
    expect(detail.successors.map((row) => [row.successorTypeCode, row.qty])).toEqual([['INVENTORY_TRANSACTION', 1], ['INVENTORY_TRANSACTION', 1]]);
  });
});
