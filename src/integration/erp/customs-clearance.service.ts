import { HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CUSTOMS_LINE,
  CUSTOMS_LOOKUP,
  CustomsClearance,
  CustomsClearances,
  CustomsLookup,
  IMPORT_ORDER_TYPE,
} from './customs-clearance';

export interface CustomsFetchLine {
  purchaseOrderLineId: number;
  lineNo: number;
  /** SAVED = 하나라 적었다 · NOT_FOUND = ERP 에 없다(적힌 값은 그대로) · MULTIPLE = 여럿이라 적지 않았다. */
  result: 'SAVED' | 'NOT_FOUND' | 'MULTIPLE';
  customsClearanceNo: string | null;
  customsClearanceSeq: number | null;
  candidates: { customsClearanceNo: string; customsClearanceSeq: number }[];
}

export interface CustomsFetchResult {
  purchaseOrderId: number;
  lines: CustomsFetchLine[];
}

/** 계약 `CustomsClearanceSelect`. */
export interface CustomsClearanceSelect {
  customsClearanceNo: string;
  customsClearanceSeq: number;
}

/** 계약 `CustomsClearanceSelected`. */
export interface CustomsClearanceSelected {
  purchaseOrderLineId: number;
  customsClearanceNo: string;
  customsClearanceSeq: number;
  customsClearanceFetchedAt: string;
}

/** 「ERP 연동 현황·이력 > 구매 발주」의 [통관번호 받아오기] — 외자 발주의 라인마다 ERP 함수를 부른다. 후보 고르기도 여기서 한다. */
@Injectable()
export class CustomsClearanceService {
  private readonly clearances: CustomsClearances;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CUSTOMS_LOOKUP) lookup: CustomsLookup | null,
  ) {
    this.clearances = new CustomsClearances(prisma, lookup);
  }

  async fetchOrder(purchaseOrderId: number): Promise<CustomsFetchResult> {
    const order = await this.prisma.purchase_order.findUnique({
      where: { purchase_order_id: BigInt(purchaseOrderId) },
      select: {
        erp_purchase_order_no: true,
        erp_order_type_code: true,
        purchase_order_line: { where: { cancelled_at: null }, orderBy: { line_no: 'asc' }, select: CUSTOMS_LINE },
      },
    });
    if (order === null) throw new NotFoundException('없는 발주입니다.');
    if (order.erp_purchase_order_no === null || order.erp_order_type_code !== IMPORT_ORDER_TYPE) {
      throw locked('외자 발주(발주유형 PO)만 통관번호를 받아 옵니다.');
    }
    if (!this.clearances.enabled) throw locked('이 서버는 ERP 통관번호 조회가 설정되어 있지 않습니다.');

    const lines: CustomsFetchLine[] = [];
    for (const line of order.purchase_order_line) {
      const fetched = await this.clearances.fetch(line);
      const kept: CustomsClearance | null =
        fetched.result === 'SAVED'
          ? fetched.clearance
          : line.erp_customs_clearance_no === null
            ? null
            : { no: line.erp_customs_clearance_no, seq: line.erp_customs_clearance_seq ?? 0 };
      lines.push({
        purchaseOrderLineId: Number(line.purchase_order_line_id),
        lineNo: line.line_no,
        result: fetched.result,
        customsClearanceNo: kept?.no ?? null,
        customsClearanceSeq: kept?.seq ?? null,
        candidates:
          fetched.result === 'MULTIPLE'
            ? fetched.candidates.map((c) => ({ customsClearanceNo: c.no, customsClearanceSeq: c.seq }))
            : [],
      });
    }
    return { purchaseOrderId, lines };
  }

  /** 여럿 받은 후보 중 하나를 고른다 — 「입고 관리」·「입하/입고 작업 기록」·「ERP 연동 현황·이력」의 [선택]. */
  async selectLine(purchaseOrderLineId: number, body: CustomsClearanceSelect): Promise<CustomsClearanceSelected> {
    const line = await this.prisma.purchase_order_line.findUnique({
      where: { purchase_order_line_id: BigInt(purchaseOrderLineId) },
      select: { ...CUSTOMS_LINE, cancelled_at: true },
    });
    if (line === null) throw new NotFoundException('없는 발주 줄입니다.');
    if (line.purchase_order.erp_purchase_order_no === null || line.purchase_order.erp_order_type_code !== IMPORT_ORDER_TYPE) {
      throw locked('외자 발주(발주유형 PO)만 통관번호를 받아 옵니다.');
    }
    if (line.cancelled_at !== null) throw locked('취소된 발주 줄은 통관번호를 고를 수 없습니다.');
    if (!this.clearances.enabled) throw locked('이 서버는 ERP 통관번호 조회가 설정되어 있지 않습니다.');

    const chosen = { no: body.customsClearanceNo, seq: body.customsClearanceSeq };
    if ((await this.clearances.choose(line, chosen)) === 'NOT_CANDIDATE') {
      throw new ContractException(HttpStatus.CONFLICT, [{
        scope: 'screen', code: 'CUSTOMS_CLEARANCE_NOT_CANDIDATE',
        message: `고른 통관번호(${chosen.no} / 순번 ${chosen.seq})는 지금 ERP에 있는 이 줄의 번호가 아닙니다. 통관번호를 다시 받아 와서 고르세요.`,
      }]);
    }
    const saved = await this.prisma.purchase_order_line.findUniqueOrThrow({
      where: { purchase_order_line_id: line.purchase_order_line_id },
      select: { erp_customs_clearance_fetched_at: true },
    });
    return {
      purchaseOrderLineId,
      customsClearanceNo: chosen.no,
      customsClearanceSeq: chosen.seq,
      customsClearanceFetchedAt: (saved.erp_customs_clearance_fetched_at as Date).toISOString(),
    };
  }
}

function locked(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
