import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';

const SUPPLIER_RETURN = 'SUPPLIER_RETURN';
const DECISION = 'DISPOSITION_DECISION';
const RETURN = 'RETURN';
/** 닫히지 않은 부적합 — 처분이 아직 남았다. */
const OPEN_NONCONFORMANCE = ['NOT_REQUESTED', 'PENDING_DECISION'];

export interface SupplierReturnCheck {
  issueTypeCode: string;
  sourceDocumentTypeCode: string;
  sourceDocumentId: bigint;
  lines: readonly { lotId: number; issueQty: number }[];
  /** 오류가 짚을 배열 이름 — 등록 `lines` · 줄 치환 `items`. */
  array: 'lines' | 'items';
  /** 줄을 고치는 전표 자신은 이미 낸 양에서 뺀다. */
  exceptIssueId?: bigint;
}

/** 다시 들어올 물건을 기다리는 반품 구분 — 교환과 공급처 재작업은 이름표만 다르다(사용자 결정 2026-12-25). */
export const AWAITS_REPLACEMENT: readonly string[] = ['EXCHANGE', 'SUPPLIER_REWORK'];

/**
 * 출고의 「교환 예정」 — 반품 처분에 구분이 있으면 그 구분이 정한다(품질이 정한 것을 창고 화면이 뒤집지 않는다).
 * 구분을 안 골랐거나 처분 없이 내는 반품이면 요청 값 그대로다. 다시 들어온 입하를 교환품으로 잇는 기준이 이 칸 하나다.
 */
export const replacementExpectedOf = (returnPlanCode: string | null | undefined, requested: boolean | null | undefined): boolean | null =>
  returnPlanCode == null ? requested ?? null : AWAITS_REPLACEMENT.includes(returnPlanCode);

/**
 * 공급사 반품 출고와 부적합 처분을 잇는다(사용자 결정 2026-12-25). 돌려주는 값은 반품 처분을 원천으로 한 반품 출고면 그 처분의 구분, 아니면 null 이다.
 * - 수입검사 불합격 자재는 「반품」 처분이 먼저다 — 처분 없이 내보내면 부적합이 열린 채 남아 입하 LOT 최종 마감이 막힌다.
 * - 반품 처분의 재고는 그 처분을 원천으로 한 공급사 반품 출고만 뺀다. 여러 번에 나눠 내도 되고 합은 처분 수량까지다
 *   (폐기 요청과 달리 판정마다 하나로 묶지 않는다 — 결재가 없고 공급사가 나눠 가져간다).
 * - 합격해 입고한 자재의 반품(원천 = 입고 전표)은 처분 없이 그대로 낸다.
 */
export async function assertSupplierReturn(tx: Prisma.TransactionClient, input: SupplierReturnCheck): Promise<{ returnPlanCode: string | null } | null> {
  const lotIds = [...new Set(input.lines.map((line) => BigInt(line.lotId)))];
  if (input.sourceDocumentTypeCode !== DECISION) {
    if (input.issueTypeCode === SUPPLIER_RETURN) await assertNoUndecidedIqcLots(tx, input, lotIds);
    return null;
  }

  // ⭐ 판정 행을 먼저 잠근다 — 두 반품 출고가 같은 「이미 낸 양」을 읽고 둘 다 서면 합이 처분 수량을 넘는다.
  await tx.$queryRaw`SELECT 1 FROM quality.disposition_decision WHERE disposition_decision_id = ${input.sourceDocumentId} FOR UPDATE`;
  const decision = await tx.disposition_decision.findUniqueOrThrow({
    where: { disposition_decision_id: input.sourceDocumentId },
    select: {
      disposition_type_code: true, decision_qty: true, return_plan_code: true,
      nonconformance: {
        select: { return_stock_transfer_id: true, nonconformance_lot: { select: { lot_id: true } }, inspection_request: { select: { target_type_code: true } } },
      },
    },
  });
  const returnDecision = decision.disposition_type_code === RETURN;
  const returnIssue = input.issueTypeCode === SUPPLIER_RETURN;
  if (!returnDecision && !returnIssue) return null;
  if (returnDecision !== returnIssue) {
    throw refuse([field('sourceDocumentId', ERROR_CODE.INVALID, returnIssue
      ? '반품 처분이 아닌 판정으로는 공급사 반품 출고를 할 수 없습니다.'
      : '반품 처분은 공급사 반품 출고로만 내보냅니다.')]);
  }

  // 다른 공장에서 넘어온 자재는 공급사가 아니라 보낸 공장으로 돌아간다 — 여기서 내보내면 받는 공장 재고가 엉뚱한 거래처로 빠진다.
  // 보낸 공장에 돌아온 불량(`return_stock_transfer_id`)은 검사 의뢰를 물려받았을 뿐 공급사로 반품하는 것이 맞다.
  const { nonconformance } = decision;
  if (nonconformance.inspection_request?.target_type_code === 'TRANSFER_ARRIVAL' && nonconformance.return_stock_transfer_id === null) {
    throw refuse([field('sourceDocumentId', ERROR_CODE.INVALID, '공장간 이동으로 받은 자재는 보낸 공장으로 반송합니다.')]);
  }

  const own = new Set(decision.nonconformance.nonconformance_lot.map((row) => row.lot_id));
  const errors = input.lines.flatMap((line, index) =>
    own.has(BigInt(line.lotId)) ? [] : [field(`${input.array}[${index}].lotId`, ERROR_CODE.INVALID, '이 반품 처분의 LOT 이 아닙니다.')]);
  if (errors.length > 0) throw refuse(errors);

  const [{ live }] = await tx.$queryRaw<{ live: Prisma.Decimal }[]>`
    SELECT coalesce(sum(gl.issue_qty), 0) AS live
      FROM logistics.goods_issue gi
      JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id
      LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id
     WHERE gi.source_document_type_code = ${DECISION} AND gi.source_document_id = ${input.sourceDocumentId}
       AND gi.status_code IN ('REGISTERED', 'POSTED', 'CANCEL_REQUESTED')
       AND NOT (gi.status_code = 'REGISTERED' AND ar.status_code IS NOT DISTINCT FROM 'REJECTED')
       AND gi.goods_issue_id <> ${input.exceptIssueId ?? 0n}`;
  const asked = input.lines.reduce((sum, line) => sum.plus(line.issueQty), new Prisma.Decimal(0));
  if (new Prisma.Decimal(live).plus(asked).greaterThan(decision.decision_qty)) {
    throw refuse([field(input.array, ERROR_CODE.RANGE,
      `반품 처분 수량을 넘습니다(처분 ${decision.decision_qty.toString()} · 이미 낸 양 ${new Prisma.Decimal(live).toString()}).`)]);
  }
  return { returnPlanCode: decision.return_plan_code };
}

/** 입고 전표를 원천으로 한 반품 — 수입검사 부적합이 열려 있거나 반품 처분이 있는 LOT 은 처분 쪽으로 보낸다. */
async function assertNoUndecidedIqcLots(tx: Prisma.TransactionClient, input: SupplierReturnCheck, lotIds: bigint[]): Promise<void> {
  const rows = await tx.nonconformance_lot.findMany({
    where: {
      lot_id: { in: lotIds },
      nonconformance: {
        inspection_request: { inspection_type_code: 'IQC' },
        OR: [{ status_code: { in: OPEN_NONCONFORMANCE } }, { disposition_decision: { some: { disposition_type_code: RETURN } } }],
      },
    },
    select: { lot_id: true, nonconformance: { select: { status_code: true } } },
  });
  const open = new Map(rows.map((row) => [row.lot_id, OPEN_NONCONFORMANCE.includes(row.nonconformance.status_code)]));
  const errors = input.lines.flatMap((line, index) => {
    const pending = open.get(BigInt(line.lotId));
    if (pending === undefined) return [];
    return [field(`${input.array}[${index}].lotId`, ERROR_CODE.INVALID, pending
      ? '판정 대기 중인 부적합의 LOT 입니다. 먼저 부적합에서 반품 처분을 하세요.'
      : '반품 처분이 있는 LOT 입니다. 그 처분으로 반품 출고하세요.')];
  });
  if (errors.length > 0) throw refuse(errors);
}

const refuse = (errors: ErrorItem[]): ContractException => new ContractException(HttpStatus.BAD_REQUEST, errors);
