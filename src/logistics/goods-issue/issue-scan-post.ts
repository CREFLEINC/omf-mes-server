import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';

/** 계약 `GoodsIssueScanPost`. */
export interface ScanPostRequest {
  versionNo: number;
  lotIds: number[];
  businessDate: string;
  occurredAt: string;
}

/** 관리웹이 등록해 두고 창고가 실물을 내보내는 출고다 — 생산 투입 · 출하 출고는 피킹이 실물 확인이라 이 길을 타지 않는다. */
const SCAN_POST_TYPES = ['SUPPLIER_RETURN', 'OTHER'];
const SHOWN_LOTS = 10;

type Tx = Pick<Prisma.TransactionClient, 'approval_request' | 'lot'>;
type ListDb = Pick<Prisma.TransactionClient, 'approval_request' | 'goods_issue'>;

export function assertScanPostType(issueTypeCode: string): void {
  if (SCAN_POST_TYPES.includes(issueTypeCode)) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    field('goodsIssueId', ERROR_CODE.INVALID, '공급사 반품과 기타출고만 PDA 에서 내보낼 수 있습니다.'),
  ]);
}

/**
 * 기타출고는 승인이 끝난 것만 내보낸다(사용자 결정 2026-12-25). 승인 게이트(`assertApproved`)는 승인을 올리지 않은 출고를
 * 통과시킨다 — 관리웹 전기의 옛 동작이고, 실물을 들고 나가는 PDA 에는 그 길을 열지 않는다. 대기 · 반려는 게이트가 먼저 막는다.
 */
export async function assertDisposalApproved(
  tx: Tx, issue: { goods_issue_id: bigint; issue_type_code: string }, targetTypeCode: string, approvalTypeCode: string,
): Promise<void> {
  if (issue.issue_type_code !== 'OTHER') return;
  const approved = await tx.approval_request.count({
    where: { target_type_code: targetTypeCode, target_id: issue.goods_issue_id, approval_type_code: approvalTypeCode, status_code: 'APPROVED' },
  });
  if (approved > 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'screen', code: ERROR_CODE.APPROVAL_REQUIRED, message: '승인받지 않은 출고입니다. 관리웹에서 승인을 받은 뒤 내보내세요.' },
  ]);
}

/** 전표의 LOT 을 하나도 빠짐없이, 다른 LOT 없이 스캔했는가 — 다른 LOT 을 들고 나가거나 하나를 두고 나가는 실수를 여기서 막는다. */
export async function assertScannedLots(tx: Tx, lines: readonly { lot_id: bigint }[], lotIds: readonly number[]): Promise<void> {
  const expected = new Set(lines.map((line) => line.lot_id));
  const scanned = new Set(lotIds.map((lotId) => BigInt(lotId)));
  const missing = [...expected].filter((lotId) => !scanned.has(lotId));
  const extra = [...scanned].filter((lotId) => !expected.has(lotId));
  if (missing.length === 0 && extra.length === 0) return;

  const lots = await tx.lot.findMany({ where: { lot_id: { in: [...missing, ...extra].slice(0, SHOWN_LOTS * 2) } }, select: { lot_id: true, lot_no: true } });
  const noOf = new Map(lots.map((lot) => [lot.lot_id, lot.lot_no]));
  const listed = (ids: readonly bigint[]): string => {
    const shown = ids.slice(0, SHOWN_LOTS).map((lotId) => noOf.get(lotId) ?? String(lotId)).join(', ');
    return ids.length > SHOWN_LOTS ? `${shown} 외 ${String(ids.length - SHOWN_LOTS)}개` : shown;
  };
  const errors: ErrorItem[] = [];
  if (missing.length > 0) errors.push(field('lotIds', ERROR_CODE.INVALID, `스캔하지 않은 LOT 이 있습니다. LOT: ${listed(missing)}`));
  if (extra.length > 0) errors.push(field('lotIds', ERROR_CODE.INVALID, `이 출고에 없는 LOT 을 스캔했습니다. LOT: ${listed(extra)}`));
  throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

/**
 * PDA 가 스캔해 내보낼 수 있는 출고 — `:scan-post` 가 받는 것과 같은 조건이다(등록 상태 · 유형 · 승인).
 * 승인 요청은 다형 참조라 관계로 못 건다 — 확정 전 후보를 먼저 뽑아 그 승인 요청만 읽는다.
 */
export async function scanPostableWhere(
  db: ListDb, sourceWarehouseId: bigint | undefined, targetTypeCode: string, approvalTypeCode: string,
): Promise<Prisma.goods_issueWhereInput> {
  const candidates = await db.goods_issue.findMany({
    where: { status_code: 'REGISTERED', issue_type_code: { in: SCAN_POST_TYPES }, ...(sourceWarehouseId === undefined ? {} : { source_warehouse_id: sourceWarehouseId }) },
    select: { goods_issue_id: true, issue_type_code: true },
  });
  const requests = candidates.length === 0 ? [] : await db.approval_request.findMany({
    where: { target_type_code: targetTypeCode, approval_type_code: approvalTypeCode, target_id: { in: candidates.map((issue) => issue.goods_issue_id) } },
    select: { target_id: true, status_code: true },
  });
  const requested = new Set(requests.map((row) => row.target_id));
  const approved = new Set(requests.filter((row) => row.status_code === 'APPROVED').map((row) => row.target_id));
  const postable = candidates.filter((issue) => approved.has(issue.goods_issue_id) || (issue.issue_type_code !== 'OTHER' && !requested.has(issue.goods_issue_id)));
  return { goods_issue_id: { in: postable.map((issue) => issue.goods_issue_id) } };
}
