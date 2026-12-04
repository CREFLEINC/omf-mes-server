import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import { DocumentIssueWriteContext } from '../../app/document-issue/document-issue-write-context';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import {
  AdjustedLotRow,
  ADJUSTED_LABEL_REMARK,
  STOCK_ADJUSTMENT_REISSUE_REASON,
  adjustedLotsSql,
  documentTypeOf,
} from './adjusted-lot-label-query.service';

/** 계약 `AdjustedLotLabelIssueCreate`. */
export interface AdjustedLotLabelIssueBody {
  printerName?: string | null;
  /** 「출력 완료」에서 다시 찍을 때 사람이 고른 재발행 사유. 비우면 «출력 대기» LOT 에만 조정 사유로 낸다. */
  reissueReasonCode?: string | null;
}

/** 계약 `AdjustedLotLabelIssue`. */
export interface AdjustedLotLabelIssueResult {
  documentIssueLogId: number;
  documentTypeCode: 'MATERIAL_LOT_LABEL' | 'PRODUCTION_LOT_LABEL';
  issueSeq: number;
  lotNo: string;
  /** 지금 이 창고의 그 LOT 재고 — 라벨에 찍을 수량. */
  qty: number;
}

/**
 * 창고 POP 「수량 변경 라벨」 발행(omf-all-around#408) — 단말 창고에서 조정이 반영된 LOT 의 자재·생산 LOT 라벨 발행 기록을 만든다.
 * 수량은 발행 순간의 창고 재고로 다시 읽어 돌려준다(목록을 띄운 사이 바뀌었을 수 있다). 재고가 0 이면 내지 않는다.
 * 사유: 출력 대기 LOT 은 서버 사유 `STOCK_ADJUSTMENT` + 비고에 실제 조정 사유·조정 번호. 사람이 사유를 고르면 그 사유.
 */
@Injectable()
export class AdjustedLotLabelIssueService {
  constructor(private readonly issues: DocumentIssueWriteService) {}

  async issueWithin(
    tx: Prisma.TransactionClient,
    lotId: number,
    body: AdjustedLotLabelIssueBody,
    scope: { plantId: bigint; warehouseId: bigint },
    context: DocumentIssueWriteContext,
  ): Promise<AdjustedLotLabelIssueResult> {
    const [row] = await tx.$queryRaw<AdjustedLotRow[]>`
      SELECT * FROM (${adjustedLotsSql(scope.plantId, scope.warehouseId, BigInt(lotId))}) b`;
    if (row === undefined) throw await notIssuableError(tx, lotId, scope);
    const chosen = typeof body.reissueReasonCode === 'string' && body.reissueReasonCode.trim() !== '' ? body.reissueReasonCode : null;
    if (chosen === null && !row.pending)
      throw new ContractException(HttpStatus.UNPROCESSABLE_ENTITY, [
        field('reissueReasonCode', ERROR_CODE.REQUIRED, '이미 다시 출력한 LOT 입니다. 재발행 사유를 고르세요.'),
      ]);
    const documentTypeCode = documentTypeOf(row.lot_type_code);
    const issued = await this.issues.issueWithin(
      tx,
      {
        documentTypeCode,
        targets: [{ targetTypeCode: 'LOT', targetId: lotId, lotId }],
        reissueReasonCode: chosen ?? STOCK_ADJUSTMENT_REISSUE_REASON,
        printerName: body.printerName ?? null,
        remarks: remarksOf(row),
      },
      context,
      { ...(chosen === null ? { systemReissueReason: STOCK_ADJUSTMENT_REISSUE_REASON } : {}), terminalScopeChecked: true },
    );
    const [issue] = issued.items;
    return {
      documentIssueLogId: issue.documentIssueLogId,
      documentTypeCode,
      issueSeq: issue.issueSeq,
      lotNo: row.lot_no,
      qty: Number(row.qty),
    };
  }
}

/** 출력 이력에 남길 실제 조정 사유 — 「수량 변경 라벨 · 운반 파손 · IA-…」. */
export function remarksOf(row: Pick<AdjustedLotRow, 'reason_code' | 'reason_name' | 'inventory_adjustment_no' | 'inventory_count_id'>): string {
  const reason = row.reason_name ?? row.reason_code;
  return [ADJUSTED_LABEL_REMARK, row.inventory_count_id === null ? reason : `실사 · ${reason}`, row.inventory_adjustment_no].join(' · ');
}

/** 목록에 없는 LOT — 이 창고 재고가 0 이면 그 사유를, 아니면 「조정된 LOT 아님」을 말한다. */
async function notIssuableError(
  tx: Prisma.TransactionClient, lotId: number, scope: { plantId: bigint; warehouseId: bigint },
): Promise<ContractException> {
  const [stock] = await tx.$queryRaw<{ qty: Prisma.Decimal | null }[]>`
    SELECT SUM(on_hand_qty) AS qty FROM inventory.inventory_balance WHERE warehouse_id = ${scope.warehouseId} AND lot_id = ${BigInt(lotId)}`;
  const empty = stock === undefined || stock.qty === null || new Prisma.Decimal(stock.qty).lessThanOrEqualTo(0);
  return new ContractException(HttpStatus.UNPROCESSABLE_ENTITY, [
    empty
      ? field('lotId', ERROR_CODE.STATE_LOCKED, '재고가 없어 출력하지 않았습니다.')
      : field('lotId', ERROR_CODE.INVALID, '이 창고에서 수량이 바뀐 LOT 이 아닙니다.'),
  ]);
}
