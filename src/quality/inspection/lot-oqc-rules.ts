import { PRODUCTION_LOT_TYPE } from '../../core/lot';
import type { LotReworkState } from './lot-oqc-rework';

/** 생산 창고 OQC 를 판정할 수 없는 이유(계약 `LotOqcLookup.blockedCode`). */
export type LotOqcBlockedCode =
  | 'NOT_PRODUCTION_LOT'
  | 'LOT_ALREADY_PICKED'
  | 'LOT_DEFECTIVE'
  | 'REWORK_NOT_DONE'
  | 'LOT_ON_HOLD'
  | 'PQC_PENDING'
  | 'NO_STOCK'
  | 'PLAN_NOT_FOUND';

export interface LotOqcFacts {
  lotTypeCode: string;
  lotStatusCode: string;
  /** 마지막 생산 창고 OQC 판정. 없으면 null. */
  lastJudgmentCode: string | null;
  /** 마지막 판정 뒤의 재작업 처분이 어디까지 됐나. 처분이 없으면 null. */
  rework: LotReworkState | null;
  /** 재고가 모두 재작업 창고에 있는, 처분 전 불합격 LOT — 바로 재검한다(omf-all-around#528). */
  retestable: boolean;
  openHold: boolean;
  picked: boolean;
  stocked: boolean;
  planFound: boolean;
}

/** 저장이 거절할 때의 문구(409). */
export const LOT_OQC_BLOCKED_MESSAGE: Readonly<Record<LotOqcBlockedCode, string>> = {
  NOT_PRODUCTION_LOT: '생산 LOT 이 아니어서 OQC 를 할 수 없습니다.',
  LOT_ALREADY_PICKED: '출하로 피킹된 LOT 입니다. 출하검사에서 판정하세요.',
  LOT_DEFECTIVE: '불량이거나 불량 처리 중인 LOT 입니다. 불합격 LOT 은 재작업 창고에 도착한 뒤 재검할 수 있습니다.',
  REWORK_NOT_DONE: '재작업 실적이 W/O 수량만큼 등록되지 않은 LOT 입니다. 재작업을 마친 뒤 검사하세요.',
  LOT_ON_HOLD: '보류 중인 LOT 입니다. 보류를 먼저 해제하세요.',
  PQC_PENDING: 'PQC 판정이 끝나지 않은 LOT 입니다.',
  NO_STOCK: '제품 창고에 이 LOT 의 재고가 없습니다.',
  PLAN_NOT_FOUND: '이 품목의 OQC 검사기준이 없거나 여러 개입니다.',
};

/**
 * 위에서부터 처음 맞는 이유 하나 — 조회와 저장이 같은 함수를 쓴다.
 * ⭐ 검사 대기(`INSPECTION_PENDING`)는 뜻이 셋이다: OQC 보류(다시 판정하면 된다) · 불합격 뒤 재작업 처분(재작업을 마치면 다시 판정한다) ·
 *    그 밖은 PQC 판정 전. PQC 전인 LOT 을 받으면 OQC 합격이 LOT 을 정상으로 돌려 PQC 를 건너뛰게 된다.
 */
export function lotOqcBlocked(facts: LotOqcFacts): LotOqcBlockedCode | null {
  if (facts.lotTypeCode !== PRODUCTION_LOT_TYPE) return 'NOT_PRODUCTION_LOT';
  if (facts.picked) return 'LOT_ALREADY_PICKED';
  const pending = facts.lotStatusCode === 'INSPECTION_PENDING';
  const retest = facts.lotStatusCode === 'DEFECTIVE' && facts.lastJudgmentCode === 'REJECTED' && facts.retestable;
  if (!pending && !retest && facts.lotStatusCode !== 'NORMAL') return 'LOT_DEFECTIVE';
  if (pending && facts.rework === 'NOT_DONE') return 'REWORK_NOT_DONE';
  const reworked = facts.rework === 'DONE';
  if (pending && !reworked && facts.lastJudgmentCode === 'REJECTED') return 'LOT_DEFECTIVE';
  if (facts.openHold) return 'LOT_ON_HOLD';
  if (pending && !reworked && facts.lastJudgmentCode !== 'HELD') return 'PQC_PENDING';
  if (!facts.stocked) return 'NO_STOCK';
  return facts.planFound ? null : 'PLAN_NOT_FOUND';
}
