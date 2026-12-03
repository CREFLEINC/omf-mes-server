import { Prisma } from '@prisma/client';

import { PrismaService } from '../../../prisma/prisma.service';
import { CustomsClearances } from '../customs-clearance';
import { goodsReceiptBuilder } from './goods-receipt.send';

const REGISTRATION = {
  registration_no: 'SDR-20261202-0001',
  plant_id: 2n,
  item_id: 3n,
  qty: new Prisma.Decimal(150),
  uom_id: 1n,
  purchase_order_line_id: 40n as bigint | null,
  // 하노이 2026-12-03 00:30.
  linked_at: new Date('2026-12-02T17:30:00.000Z') as Date | null,
};
const ORDER_LINE = {
  purchase_order_line_id: 40n,
  line_no: 2,
  uom_id: 1n,
  erp_storage_location_code: 'SL01',
  erp_customs_clearance_no: null,
  erp_customs_clearance_seq: null,
  purchase_order: {
    erp_purchase_order_no: '4500001234' as string | null,
    erp_order_type_code: 'LC',
    erp_purchase_group_code: 'P01',
    erp_io_type_code: 'I01',
    partner: { erp_partner_code: 'V0001' },
  },
};

function build(registration: Partial<typeof REGISTRATION> = {}, line: Partial<typeof ORDER_LINE> = {}, baseUomId = 1n) {
  const prisma = {
    stock_direct_registration: { findUniqueOrThrow: async () => ({ ...REGISTRATION, ...registration }) },
    purchase_order_line: { findUniqueOrThrow: async () => ({ ...ORDER_LINE, ...line }) },
    item: { findUniqueOrThrow: async () => ({ item_code: 'RM-001', base_uom_id: baseUomId }) },
    uom: { findUniqueOrThrow: async () => ({ uom_code: 'EA' }) },
    plant: { findUniqueOrThrow: async () => ({ plant_code: 'PL11', timezone_code: 'Asia/Ho_Chi_Minh' }) },
  } as unknown as PrismaService;
  return goodsReceiptBuilder(prisma, new CustomsClearances(prisma, null)).build({
    id: 1n, interfaceCode: 'IF-GR-SEND', targetTypeCode: 'STOCK_DIRECT_REGISTRATION', targetId: 11n, payload: {},
  });
}

describe('goodsReceiptBuilder — 재고 직접 등록 [발주 연결](omf-all-around#383)', () => {
  it('이은 ERP P/O 라인 한 행 — 키는 등록번호, 입고 일시는 이은 시각(공장 현지), 검사 N', async () => {
    const rows = await build();
    expect(rows).toHaveLength(1);
    expect(rows[0].table.name).toBe('T_IF_RCV_GR_INFOR_KO324');
    expect(rows[0].values).toMatchObject({
      POP_INF_KEY: 'SDR-20261202-0001',
      PLANT_CD: 'PL11',
      ITEM_CD: 'RM-001',
      PO_NO: '4500001234',
      PO_SEQ_NO: 2,
      GR_QTY: '150',
      GR_UNIT: 'EA',
      SL_CD: 'SL01',
      BP_CD: 'V0001',
      PUR_GRP_CD: 'P01',
      IO_TYPE_CD: 'I01',
      INSPECT_FLAG: 'N',
      CC_NO: '',
      CC_SEQ_NO: 0,
    });
    expect(rows[0].values.RCPT_DT).toBe('2026-12-03 00:30:00');
  });

  it('MES 발주(ERP 번호 없음)면 보낼 것이 없다', async () => {
    expect(await build({}, { purchase_order: { ...ORDER_LINE.purchase_order, erp_purchase_order_no: null } })).toEqual([]);
  });

  it('단위가 기본단위 · 발주 라인과 다르거나 연결이 없으면 던진다', async () => {
    await expect(build({}, {}, 9n)).rejects.toThrow('환산');
    await expect(build({}, { uom_id: 2n })).rejects.toThrow('환산');
    await expect(build({ purchase_order_line_id: null, linked_at: null })).rejects.toThrow('P/O 라인이 없다');
  });
});
