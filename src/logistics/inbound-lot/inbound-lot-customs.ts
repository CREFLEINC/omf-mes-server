import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { CUSTOMS_LINE, CustomsClearances, IMPORT_ORDER_TYPE } from '../../integration/erp/customs-clearance';
import { PrismaService } from '../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;
type Candidate = { customsClearanceNo: string; customsClearanceSeq: number };

/** 최종 마감 전에 ERP 에 물은 결과(라인마다) — 번호를 하나로 정하지 못한 라인만 담는다. */
export interface CustomsAsked {
  result: 'NOT_FOUND' | 'MULTIPLE' | 'ERP_ERROR';
  candidates: Candidate[];
}

/** 계약 `InboundLotCustomsMissing` — 최종 마감 409 `details.customsMissing[]`. */
export interface InboundLotCustomsMissing extends CustomsAsked {
  purchaseOrderLineId: number;
  erpPurchaseOrderNo: string;
  lineNo: number;
  itemCode: string;
  itemName: string;
}

/** ERP 함수가 설정되지 않은 서버는 `null` — 막지 않는다(구매입고 보내기도 빈 값으로 보낸다). */
export type CustomsPrecheck = Map<bigint, CustomsAsked> | null;

/** 외자(ERP 발주유형 PO) 라인인데 통관번호가 비었나 — 저장된 값만 본다. */
export function isCustomsMissing(line: {
  erp_customs_clearance_no: string | null; purchase_order: { erp_order_type_code: string | null; erp_purchase_order_no: string | null };
}): boolean {
  return line.purchase_order.erp_order_type_code === IMPORT_ORDER_TYPE && line.purchase_order.erp_purchase_order_no !== null && line.erp_customs_clearance_no === null;
}

/** 이 입하 줄에 배정된 외자 P/O 라인 중 통관번호가 빈 라인. */
function missingLines(db: Db, inboundReceiptLineId: bigint) {
  return db.purchase_order_line.findMany({
    where: {
      erp_customs_clearance_no: null,
      purchase_order: { erp_order_type_code: IMPORT_ORDER_TYPE, erp_purchase_order_no: { not: null } },
      inbound_receipt_po_allocation: { some: { inbound_receipt_line_id: inboundReceiptLineId } },
    },
    orderBy: [{ purchase_order_id: 'asc' }, { line_no: 'asc' }],
    select: { ...CUSTOMS_LINE, item: { select: { item_code: true, item_name: true } } },
  });
}

/**
 * 트랜잭션 «밖»에서 ERP 에 묻는다 — 번호가 하나면 라인에 적어 최종 마감이 그대로 지나가게 한다(사용자 결정 2026-12-14).
 * 여럿·없음·연결 실패는 적지 않고 결과만 돌려준다.
 */
export async function askCustoms(prisma: PrismaService, clearances: CustomsClearances, inboundLotId: bigint): Promise<CustomsPrecheck> {
  if (!clearances.enabled) return null;
  const lot = await prisma.inbound_lot.findUnique({ where: { inbound_lot_id: inboundLotId }, select: { inbound_receipt_line_id: true } });
  const asked = new Map<bigint, CustomsAsked>();
  if (lot === null) return asked;
  for (const line of await missingLines(prisma, lot.inbound_receipt_line_id)) {
    try {
      const fetched = await clearances.fetch(line);
      if (fetched.result === 'NOT_FOUND') asked.set(line.purchase_order_line_id, { result: 'NOT_FOUND', candidates: [] });
      if (fetched.result === 'MULTIPLE') {
        const candidates = fetched.candidates.map((c) => ({ customsClearanceNo: c.no, customsClearanceSeq: c.seq }));
        asked.set(line.purchase_order_line_id, { result: 'MULTIPLE', candidates });
      }
    } catch {
      asked.set(line.purchase_order_line_id, { result: 'ERP_ERROR', candidates: [] });
    }
  }
  return asked;
}

/** 줄마다 사용자에게 보일 안내 — 무엇이 문제고 무엇을 하면 되는지. */
function guidance(line: InboundLotCustomsMissing): string {
  // 문장을 통째로 적는다 — 거절 문구 번역 표가 문장 모양으로 찾는다(messages-vi/customs.ts).
  if (line.result === 'MULTIPLE') {
    return `${line.erpPurchaseOrderNo} ${line.lineNo}번 줄(${line.itemCode} ${line.itemName})에 통관번호가 ${line.candidates.length}개 있습니다. 실제로 통관된 번호 하나를 고른 뒤 다시 최종 마감하세요.`;
  }
  if (line.result === 'ERP_ERROR') {
    return `${line.erpPurchaseOrderNo} ${line.lineNo}번 줄(${line.itemCode} ${line.itemName})의 통관번호를 지금 ERP에서 확인하지 못했습니다. 잠시 뒤 다시 최종 마감하세요.`;
  }
  return `${line.erpPurchaseOrderNo} ${line.lineNo}번 줄(${line.itemCode} ${line.itemName})의 통관번호가 아직 ERP에 없습니다. ERP에 통관 정보가 등록되면 다시 최종 마감하세요.`;
}

/** 트랜잭션 안에서 다시 본다 — 그 사이 배정이 바뀌었어도 빈 라인이 남으면 409 `CUSTOMS_CLEARANCE_REQUIRED`. */
export async function assertCustomsFilled(tx: Prisma.TransactionClient, inboundReceiptLineId: bigint, precheck: CustomsPrecheck): Promise<void> {
  if (precheck === null) return;
  const lines = await missingLines(tx, inboundReceiptLineId);
  if (lines.length === 0) return;
  const customsMissing: InboundLotCustomsMissing[] = lines.map((line) => ({
    purchaseOrderLineId: Number(line.purchase_order_line_id),
    erpPurchaseOrderNo: line.purchase_order.erp_purchase_order_no as string,
    lineNo: line.line_no,
    itemCode: line.item.item_code,
    itemName: line.item.item_name,
    // 묻고 난 뒤 새로 배정된 라인은 결과가 없다 — 없음으로 안내하고, 다시 누르면 그때 묻는다.
    ...(precheck.get(line.purchase_order_line_id) ?? { result: 'NOT_FOUND', candidates: [] }),
  }));
  throw new ContractException(
    HttpStatus.CONFLICT,
    customsMissing.map((line) => ({ scope: 'screen' as const, code: 'CUSTOMS_CLEARANCE_REQUIRED', message: guidance(line) })),
    { details: { customsMissing } },
  );
}
