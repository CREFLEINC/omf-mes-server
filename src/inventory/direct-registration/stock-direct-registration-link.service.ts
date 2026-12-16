import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { IF_GOODS_RECEIPT, IF_WO_CLOSE, OutboxService } from '../../core/outbox';
import { roomOf } from '../../logistics/inbound-receipt/inbound-allocation';
import { lockOrderLine } from '../../logistics/inbound-receipt/inbound-allocation.service';
import { CLOSED_ORDER_STATUSES } from '../../logistics/purchase-order/purchase-order-receipt';
import { PrismaService } from '../../prisma/prisma.service';
import { POSTED, STOCK_DIRECT_REGISTRATION, linkMessageKey } from './stock-direct-registration-rules';
import { StockDirectRegistrationQueryService, StockDirectRegistrationDetailView } from './stock-direct-registration-query.service';
import { lockRow } from './stock-direct-registration.service';

type Tx = Prisma.TransactionClient;
type Registration = Prisma.stock_direct_registrationGetPayload<object>;

/** 연결 한 번이 바꾸는 것 — 등록 행에 남길 대상 칸과 적재할 인터페이스. */
interface LinkWork {
  columns: Pick<Prisma.stock_direct_registrationUncheckedUpdateInput, 'purchase_order_line_id' | 'production_order_id'>;
  interfaceCode: string;
}

/**
 * 반영된 직접 등록을 ERP 문서에 «한 번» 잇는다(omf-all-around#383). 등록 때는 P/O · ERP W/O 가 없어 ERP 로 보낼 수 없었다.
 * - 자재 → ERP P/O 라인([발주 연결]) — 그 라인의 받은 수량이 오르고(입고 뒤 배정과 같은 한도) ERP 구매입고가 적재된다.
 * - 생산 → ERP W/O([작업지시 연결]) — ERP 생산입고가 적재된다. MES W/O 진척 · 수량은 바꾸지 않는다.
 * - 반제품은 잇지 않는다. 결재 없이 바로 잇는다.
 */
@Injectable()
export class StockDirectRegistrationLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly queries: StockDirectRegistrationQueryService,
  ) {}

  linkPurchaseOrder(id: number, version: number, purchaseOrderLineId: number, appUserId: number): Promise<StockDirectRegistrationDetailView> {
    return this.link(id, version, appUserId, 'MATERIAL', async (tx, row) => {
      const at = 'purchaseOrderLineId';
      // P/O 헤더를 잠근다 — 입하 · 입고가 같은 헤더를 잠그고 받은 수량을 올린다.
      const target = await lockOrderLine(tx, BigInt(purchaseOrderLineId), at);
      if (target.item_id !== row.item_id || target.uom_id !== row.uom_id || target.purchase_order.plant_id !== row.plant_id) {
        throw one(field(at, ERROR_CODE.INVALID, '같은 공장 · 품목 · 단위의 P/O 라인이어야 합니다.'));
      }
      if (target.cancelled_at !== null || CLOSED_ORDER_STATUSES.includes(target.purchase_order.status_code)) {
        throw one(field(at, ERROR_CODE.INVALID, '취소했거나 닫힌 P/O 라인입니다.'));
      }
      if (target.purchase_order.erp_purchase_order_no === null) {
        throw one(field(at, ERROR_CODE.INVALID, 'ERP P/O 라인이 아닙니다.'));
      }
      // 입하 등록 · 입고 뒤 배정과 같은 한도(발주 + 초과 허용치) — 넘기면 `ck_po_line_received` 가 500 으로 막는다.
      if (row.qty.greaterThan(roomOf(target))) {
        throw one(field(at, ERROR_CODE.QTY_EXCEEDS_ORDERED, '발주 수량과 허용치를 넘습니다.'));
      }
      await tx.purchase_order_line.update({
        where: { purchase_order_line_id: target.purchase_order_line_id },
        data: { received_qty: { increment: row.qty }, updated_by: BigInt(appUserId) },
      });
      return { columns: { purchase_order_line_id: target.purchase_order_line_id }, interfaceCode: IF_GOODS_RECEIPT };
    });
  }

  linkProductionOrder(id: number, version: number, productionOrderId: number, appUserId: number): Promise<StockDirectRegistrationDetailView> {
    return this.link(id, version, appUserId, 'PRODUCTION', async (tx, row) => {
      const at = 'productionOrderId';
      const order = await tx.production_order.findUnique({
        where: { production_order_id: BigInt(productionOrderId) },
        select: { production_order_id: true, plant_id: true, item_id: true, uom_id: true, status_code: true, erp_order_no: true, erp_operation_no: true },
      });
      if (order === null) throw one(field(at, ERROR_CODE.INVALID, '없는 ERP W/O 입니다.'));
      if (order.erp_order_no === null) throw one(field(at, ERROR_CODE.INVALID, 'ERP W/O 가 아닙니다.'));
      if (order.item_id !== row.item_id || order.plant_id !== row.plant_id) {
        throw one(field(at, ERROR_CODE.INVALID, '같은 공장 · 품목의 ERP W/O 여야 합니다.'));
      }
      // 수불은 품목 기본단위로 한다(9/3 고객 답) — 생산입고 송신이 같은 규칙으로 거른다.
      if (order.uom_id !== row.uom_id) throw one(field(at, ERROR_CODE.INVALID, '단위가 품목 기본단위와 다른 ERP W/O 입니다.'));
      if (order.status_code === 'CANCELLED') throw one(field(at, ERROR_CODE.INVALID, '취소된 ERP W/O 입니다.'));
      if (order.erp_operation_no === null || order.erp_operation_no.trim() === '') {
        throw one(field(at, ERROR_CODE.INVALID, '공정번호(OPR_NO)가 없는 ERP W/O 입니다.'));
      }
      return { columns: { production_order_id: order.production_order_id }, interfaceCode: IF_WO_CLOSE };
    });
  }

  private async link(
    id: number,
    version: number,
    appUserId: number,
    lotTypeCode: 'MATERIAL' | 'PRODUCTION',
    work: (tx: Tx, row: Registration) => Promise<LinkWork>,
  ): Promise<StockDirectRegistrationDetailView> {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, id, version);
      const row = await tx.stock_direct_registration.findUnique({ where: { stock_direct_registration_id: BigInt(id) } });
      if (row === null) throw new NotFoundException('없는 재고 직접 등록입니다.');
      assertLinkable(row, lotTypeCode);
      const done = await work(tx, row);
      const now = new Date();
      await tx.stock_direct_registration.update({
        where: { stock_direct_registration_id: row.stock_direct_registration_id },
        data: {
          ...done.columns, linked_at: now, linked_by: BigInt(appUserId),
          updated_by: BigInt(appUserId), updated_at: now, version_no: { increment: 1 },
        },
      });
      await this.outbox.enqueue(tx, {
        interfaceCode: done.interfaceCode,
        messageKey: linkMessageKey(done.interfaceCode, row.registration_no),
        targetTypeCode: STOCK_DIRECT_REGISTRATION,
        targetId: row.stock_direct_registration_id,
        payload: { registrationNo: row.registration_no },
      });
    });
    return this.queries.get(id, appUserId);
  }
}

function assertLinkable(row: Registration, lotTypeCode: 'MATERIAL' | 'PRODUCTION'): void {
  if (row.lot_type_code !== lotTypeCode) {
    const message = row.lot_type_code === 'WIP'
      ? '반제품 등록은 ERP 문서에 연결하지 않습니다.'
      : lotTypeCode === 'MATERIAL' ? '자재 등록만 발주에 연결합니다.' : '생산 등록만 ERP W/O 에 연결합니다.';
    throw new ContractException(HttpStatus.BAD_REQUEST, [field('lotTypeCode', ERROR_CODE.INVALID, message)]);
  }
  if (row.status_code !== POSTED) {
    throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '반영된 등록만 연결할 수 있습니다.'));
  }
  if (row.linked_at !== null) {
    throw one(field('statusCode', ERROR_CODE.STATE_LOCKED, '이미 연결한 등록입니다.'));
  }
}
