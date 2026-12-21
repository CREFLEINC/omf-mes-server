import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';
import { GoodsReceiptCreate, GoodsReceiptRequest } from './receipt-posting';

export const PRODUCT_RECEIPT = 'PRODUCT';

/**
 * 제품 LOT 의 판정 → 입고 잔고의 품질·재고 상태. 검사 대기(PQC 전)도 지금처럼 가용으로 받는다 — 쓰지 못하게 막는 것은 LOT 상태다(#302).
 * 폐기는 표에 없다(입고하지 않는다).
 */
const STATUS_OF_PRODUCT_LOT: Readonly<Record<string, { quality: string; inventory: string }>> = {
  NORMAL: { quality: 'NORMAL', inventory: 'AVAILABLE' },
  INSPECTION_PENDING: { quality: 'INSPECTION_PENDING', inventory: 'AVAILABLE' },
  DEFECTIVE: { quality: 'DEFECTIVE', inventory: 'ON_HOLD' },
};

/**
 * 제품 입고(`PRODUCT`)의 두 상태를 그 LOT 의 «지금» 판정으로 채운다 — 화면이 보낸 값은 쓰지 않는다(사용자 결정 2026-12-14).
 * PDA(M-04-04)가 늘 검사 대기를 보내 PQC 생략·합격으로 이미 정상인 제품이 검사 대기 잔고로 섰고, 그 LOT 이 같은 자리로 정상으로
 * 다시 들어오면 품질만 다른 잔고 줄이 둘이 돼 피킹·출하·이동이 거절됐다(문의 031). 거절하지 않고 덮어쓰는 것은 오프라인으로 모았다
 * 보내는 PDA 가 찍은 뒤에 판정이 바뀌어도 막히지 않게 하려는 것이다.
 * ⛔ 전기 트랜잭션 안에서 `assertInboundLotsWithin` 이 LOT 을 잠근 «뒤»에 부른다 — 판정과 한 줄로 서야 읽은 상태가 전기 때까지 맞다.
 */
export async function withProductReceiptStatuses(tx: Prisma.TransactionClient, input: GoodsReceiptRequest): Promise<GoodsReceiptCreate> {
  const lots = input.receiptTypeCode !== PRODUCT_RECEIPT ? [] : await tx.lot.findMany({
    where: { lot_id: { in: input.lines.map((line) => BigInt(line.lotId)) } },
    select: { lot_id: true, status_code: true },
  });
  const statusOf = new Map(lots.map((lot) => [Number(lot.lot_id), lot.status_code]));
  const toDefectWarehouse = lots.some((lot) => lot.status_code === 'DEFECTIVE')
    && (await tx.warehouse.findUnique({ where: { warehouse_id: input.warehouseId }, select: { is_defect: true } }))?.is_defect === true;
  const errors: ErrorItem[] = [];
  // 입고 전 OQC(사용자 결정 2026-12-21) — 마지막 판정이 보류·불합격인 LOT 은 재작업·재검으로 합격하기 전에 제품 창고로 들어오지 못한다.
  const unpassed = input.receiptTypeCode !== PRODUCT_RECEIPT ? new Set<number>()
    : new Set([...(await lotOqcJudgments(tx, lots.map((lot) => lot.lot_id)))].filter(([, last]) => last.judgmentCode !== 'ACCEPTED').map(([id]) => Number(id)));
  const lines = input.lines.map((line, index) => {
    const lotStatus = statusOf.get(line.lotId);
    if (lotStatus === undefined) return requestedStatuses(line, index, errors);
    const status = STATUS_OF_PRODUCT_LOT[lotStatus];
    if (lotStatus !== 'DEFECTIVE' && unpassed.has(line.lotId)) {
      errors.push(lotError(index, 'OQC 에서 보류·불합격된 LOT 은 재작업을 마치고 다시 합격하기 전에 입고할 수 없습니다.'));
    } else if (status === undefined) {
      errors.push(lotError(index, '폐기된 LOT 은 입고할 수 없습니다.'));
    } else if (lotStatus === 'DEFECTIVE' && !toDefectWarehouse) {
      errors.push(lotError(index, '불량 LOT 은 불량창고로만 입고할 수 있습니다.'));
    }
    return { ...line, qualityStatusCode: status?.quality ?? lotStatus, inventoryStatusCode: status?.inventory ?? 'AVAILABLE' };
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return { ...input, lines };
}

/** 제품 입고가 아니면 두 상태는 화면이 정한다 — 그대로 필수다. */
export function assertRequestedStatuses(input: GoodsReceiptRequest): void {
  if (input.receiptTypeCode === PRODUCT_RECEIPT) return;
  const errors: ErrorItem[] = [];
  input.lines.forEach((line, index) => requestedStatuses(line, index, errors));
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function requestedStatuses(line: GoodsReceiptRequest['lines'][number], index: number, errors: ErrorItem[]): GoodsReceiptCreate['lines'][number] {
  for (const name of ['qualityStatusCode', 'inventoryStatusCode'] as const) {
    if (line[name] == null) {
      errors.push({ scope: 'field', field: `lines[${index}].${name}`, code: ERROR_CODE.REQUIRED, message: '제품 입고가 아니면 필수입니다.' });
    }
  }
  return { ...line, qualityStatusCode: line.qualityStatusCode ?? '', inventoryStatusCode: line.inventoryStatusCode ?? '' };
}

function lotError(index: number, message: string): ErrorItem {
  return { scope: 'field', field: `lines[${index}].lotId`, code: ERROR_CODE.STATE_LOCKED, message };
}
