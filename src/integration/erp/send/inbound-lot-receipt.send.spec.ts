import { Prisma } from '@prisma/client';

import { PrismaService } from '../../../prisma/prisma.service';
import { CustomsClearances } from '../customs-clearance';
import { inboundLotReceiptRows } from './inbound-lot-receipt.send';

const d = (value: number): Prisma.Decimal => new Prisma.Decimal(value);

function orderLine(id: number, lineNo: number, orderDate: string, erpNo: string | null, uomId = 1n) {
  return {
    purchase_order_line_id: BigInt(id),
    line_no: lineNo,
    uom_id: uomId,
    erp_storage_location_code: 'S240' as string | null,
    erp_customs_clearance_no: null,
    erp_customs_clearance_seq: null,
    purchase_order: {
      purchase_order_no: `PO-${String(id)}`,
      order_date: new Date(`${orderDate}T00:00:00.000Z`),
      erp_purchase_order_no: erpNo,
      erp_order_type_code: 'LC',
      erp_purchase_group_code: 'P01',
      erp_io_type_code: 'I01',
      partner: { erp_partner_code: 'V0001' },
    },
  };
}

const INBOUND_LOT = {
  inbound_lot_no: 'IL-20261201-0001',
  status_code: 'FINALIZED',
  // UTC 12-02 17:30 = 하노이 12-03 00:30. 현지 시각으로는 날짜가 넘어간다.
  finalized_at: new Date('2026-12-02T17:30:00.000Z') as Date | null,
  uom_id: 1n,
  plant: { plant_code: 'PL11', timezone_code: 'Asia/Ho_Chi_Minh' },
  item: { item_code: 'RM-001', base_uom_id: 1n },
  uom: { uom_code: 'EA' },
};

interface Allocation {
  qty: number;
  line: ReturnType<typeof orderLine>;
}

function build(allocations: Allocation[], receipts: number[], inboundLot: Partial<typeof INBOUND_LOT> = {}, receiptUomId = 1n) {
  const prisma = {
    inbound_lot: {
      findUniqueOrThrow: async () => ({
        ...INBOUND_LOT,
        ...inboundLot,
        inbound_receipt_line: {
          inspection_required: true,
          inbound_receipt_po_allocation: allocations.map((row) => ({ allocated_qty: d(row.qty), purchase_order_line: row.line })),
        },
      }),
    },
    goods_receipt_line: {
      findMany: async () => receipts.map((qty) => ({ receipt_qty: d(qty), uom_id: receiptUomId, goods_receipt: { warehouse: { is_defect: false } } })),
    },
    stock_transfer_line: { findMany: async () => [] },
  } as unknown as PrismaService;
  return inboundLotReceiptRows(prisma, new CustomsClearances(prisma, null), 7n);
}

const OLD = orderLine(40, 2, '2026-10-01', '4500001234');
const NEW = orderLine(41, 1, '2026-11-01', '4500005678');
const MES = orderLine(42, 1, '2026-09-01', null);

describe('inboundLotReceiptRows — 최종 마감한 입하 LOT 의 구매입고(omf-all-around#265)', () => {
  it('ERP 발주 라인마다 한 행 — 키는 입하 LOT 번호, 입고 일시는 최종 마감 시각의 공장 현지 시각', async () => {
    const rows = await build([{ qty: 40, line: NEW }, { qty: 60, line: OLD }], [50, 30]);
    expect(rows.map((row) => row.table.name)).toEqual(['T_IF_RCV_GR_INFOR_KO324', 'T_IF_RCV_GR_INFOR_KO324']);
    expect(rows.map((row) => [row.values.PO_NO, row.values.PO_SEQ_NO, row.values.GR_QTY])).toEqual([
      ['4500001234', 2, '60'],
      ['4500005678', 1, '20'],
    ]);
    expect(rows[0].values).toMatchObject({
      POP_INF_KEY: 'IL-20261201-0001',
      PLANT_CD: 'PL11',
      ITEM_CD: 'RM-001',
      GR_UNIT: 'EA',
      SL_CD: 'S240',
      BP_CD: 'V0001',
      PUR_GRP_CD: 'P01',
      IO_TYPE_CD: 'I01',
      INSPECT_FLAG: 'Y',
      RCPT_DT: '2026-12-03 00:30:00',
    });
  });

  it('MES 발주 몫은 수량만 채우고 행을 만들지 않는다 · ERP 발주 몫이 0이면 보낼 행이 없다', async () => {
    // 가장 오래된 MES 발주가 30 을 먼저 채워 ERP 라인에는 20 만 간다.
    const rows = await build([{ qty: 60, line: OLD }, { qty: 30, line: MES }], [50]);
    expect(rows.map((row) => [row.values.PO_NO, row.values.GR_QTY])).toEqual([['4500001234', '20']]);
    expect(await build([{ qty: 60, line: OLD }, { qty: 30, line: MES }], [30])).toEqual([]);
    expect(await build([{ qty: 60, line: OLD }], [])).toEqual([]);
  });

  it('최종 마감되지 않은 입하 LOT 이면 던진다', async () => {
    await expect(build([{ qty: 60, line: OLD }], [60], { status_code: 'RECEIVED', finalized_at: null })).rejects.toThrow('최종 마감되지 않았다');
  });

  it('ERP 발주 라인에 창고가 없으면 입하 LOT 번호를 적어 던진다', async () => {
    const noStorage = { ...OLD, erp_storage_location_code: null };
    await expect(build([{ qty: 60, line: noStorage }], [60])).rejects.toThrow('입하 LOT IL-20261201-0001 — ERP 발주 4500001234 라인 2 에 창고(SL_CD)가 없다');
  });

  it('단위가 품목 기본단위·발주 라인과 다르면 던진다', async () => {
    await expect(build([{ qty: 60, line: OLD }], [60], { uom_id: 9n })).rejects.toThrow('환산');
    await expect(build([{ qty: 60, line: OLD }], [60], {}, 9n)).rejects.toThrow('환산');
    await expect(build([{ qty: 60, line: orderLine(43, 1, '2026-10-01', '4500009999', 2n) }], [60])).rejects.toThrow('환산');
  });
});
