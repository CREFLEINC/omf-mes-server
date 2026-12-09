import { Prisma } from '@prisma/client';

import { CustomsClearance } from '../customs-clearance';
import { RowDraft } from '../outbound-rows';
import { GR_INFOR } from '../rcv-tables';
import { relayDateTime } from './relay-time';

/** 인터페이스 키(POP_INF_KEY) 칸 길이. MES 입고번호나 입하 LOT 번호를 그대로 쓴다. */
export const POP_INF_KEY_LENGTH = 25;

export const ORDER_LINE = {
  purchase_order_line_id: true,
  line_no: true,
  uom_id: true,
  erp_storage_location_code: true,
  erp_customs_clearance_no: true,
  erp_customs_clearance_seq: true,
  purchase_order: {
    select: {
      purchase_order_no: true,
      order_date: true,
      erp_purchase_order_no: true,
      erp_order_type_code: true,
      erp_purchase_group_code: true,
      erp_io_type_code: true,
      partner: { select: { erp_partner_code: true } },
    },
  },
} satisfies Prisma.purchase_order_lineSelect;
export type OrderLine = Prisma.purchase_order_lineGetPayload<{ select: typeof ORDER_LINE }>;

export interface Receipt {
  /** 오류 문구에 적을 문서 이름. 없으면 「입고 {입고번호}」. */
  label?: string;
  goods_receipt_no: string;
  receipt_datetime: Date;
  plant: { plant_code: string; timezone_code: string };
}

export interface Share {
  orderLine: OrderLine;
  itemCode: string;
  uomCode: string;
  qty: Prisma.Decimal;
  inspected: boolean;
}

export function rowOf(receipt: Receipt, share: Share, customs: CustomsClearance): RowDraft {
  const { orderLine } = share;
  const order = orderLine.purchase_order;
  const at = `${receipt.label ?? `입고 ${receipt.goods_receipt_no}`} — ERP 발주 ${order.erp_purchase_order_no} 라인 ${orderLine.line_no}`;
  if (orderLine.erp_storage_location_code === null) throw new Error(`${at} 에 창고(SL_CD)가 없다`);
  if (order.erp_purchase_group_code === null) throw new Error(`${at} — 발주에 구매그룹(PUR_GRP_CD)이 없다`);
  if (order.partner.erp_partner_code === null) throw new Error(`${at} — 공급사에 ERP 거래처 코드가 없다`);
  return {
    table: GR_INFOR,
    values: {
      POP_INF_KEY: receipt.goods_receipt_no,
      PLANT_CD: receipt.plant.plant_code,
      ITEM_CD: share.itemCode,
      PO_NO: order.erp_purchase_order_no,
      PO_SEQ_NO: orderLine.line_no,
      GR_QTY: share.qty.toFixed(),
      GR_UNIT: share.uomCode,
      SL_CD: orderLine.erp_storage_location_code,
      TRACKING_NO: '',
      LOT_NO: '',
      LOT_SUB_NO: 0,
      MAKER_LOT_NO: null,
      MAKER_LOT_SUB_NO: 0,
      RCPT_DT: relayDateTime(receipt.receipt_datetime, receipt.plant.timezone_code),
      BP_CD: order.partner.erp_partner_code,
      PUR_GRP_CD: order.erp_purchase_group_code,
      IO_TYPE_CD: order.erp_io_type_code,
      INSPECT_FLAG: share.inspected ? 'Y' : 'N',
      INSPECT_METHOD_CD: null,
      CC_NO: customs.no,
      CC_SEQ_NO: customs.seq,
      LLC_SEQ_NO: 0,
      IV_SEQ_NO: 0,
      GM_SUB_SEQ_NO: 0,
    },
  };
}
