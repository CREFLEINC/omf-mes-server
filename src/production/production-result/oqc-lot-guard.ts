import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { Tx } from '../../core/lot';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';
import { lockLots } from './result-correct-lots';

const PASSED_MESSAGE =
  'OQC 에 합격한 LOT 은 수량을 늘릴 수 없습니다. 다른 생산 LOT 에 담거나, OQC 를 보류로 다시 판정한 뒤 늘리고 다시 검사하세요.';
const REJECTED_CORRECT_MESSAGE =
  'OQC 불합격 LOT은 실적 수량을 고칠 수 없습니다. 재작업 뒤 다시 합격하거나 정상으로 처리된 다음 고쳐 주세요.';
const REJECTED_ADD_MESSAGE = 'OQC 불합격 LOT 에는 실적을 더 담을 수 없습니다. 다른 생산 LOT 에 담아 주세요.';

/**
 * LOT 마다 OQC 가 어디까지 왔나 — 판정이 없으면 맵에 없다. 불합격 LOT 을 정상으로 처리했으면 합격과 같다(그 수량만 받아들인 것이다).
 * ⛔ LOT 을 잠근 뒤에 부른다 — 판정 저장도 LOT 을 먼저 잠가, 동시에 들어온 판정을 놓치지 않는다.
 */
async function oqcStandings(tx: Tx, lotIds: readonly bigint[]): Promise<Map<bigint, 'PASSED' | 'REJECTED' | 'HELD'>> {
  const judgments = await lotOqcJudgments(tx, lotIds);
  if (judgments.size === 0) return new Map();
  const normal = new Set((await tx.lot.findMany({
    where: { lot_id: { in: [...judgments.keys()] }, status_code: 'NORMAL' }, select: { lot_id: true },
  })).map((lot) => lot.lot_id));
  return new Map([...judgments].map(([lotId, { judgmentCode }]) => {
    if (judgmentCode === 'HELD') return [lotId, 'HELD'];
    return [lotId, judgmentCode === 'REJECTED' && !normal.has(lotId) ? 'REJECTED' : 'PASSED'];
  }));
}

const locked = (message: string) => new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);

/**
 * 새 실적을 담을 LOT — 합격한 LOT 에 담으면 검사하지 않은 물건이 합격품에 섞인다(사용자 결정 2026-12-25). 불합격 LOT 은 부적합 수량과 어긋난다.
 * 추적 시스템 연동 W/O 는 W/O 하나를 LOT 하나로 이어 만들고 검사도 그 시스템에서 한다 — 막지 않는다.
 */
export async function assertOqcAcceptsResult(tx: Tx, workOrderId: bigint, lotIds: readonly bigint[]): Promise<void> {
  await lockLots(tx, lotIds);
  const standings = new Set((await oqcStandings(tx, lotIds)).values());
  if (!standings.has('PASSED') && !standings.has('REJECTED')) return;
  if (await isTrackingSystemWorkOrder(tx, workOrderId)) return;
  throw locked(standings.has('REJECTED') ? REJECTED_ADD_MESSAGE : PASSED_MESSAGE);
}

/**
 * 정정으로 수량이 바뀌는 LOT — 불합격이면 어느 쪽으로도 바꾸지 않는다(부적합·처분·재작업 W/O 가 그 수량으로 서 있다). 합격이면 늘리지 않는다.
 */
export async function assertOqcAcceptsCorrection(tx: Tx, deltas: readonly { lotId: bigint; qty: Prisma.Decimal }[]): Promise<void> {
  const standings = await oqcStandings(tx, deltas.map((delta) => delta.lotId));
  if ([...standings.values()].includes('REJECTED')) throw locked(REJECTED_CORRECT_MESSAGE);
  if (deltas.some((delta) => delta.qty.greaterThan(0) && standings.get(delta.lotId) === 'PASSED')) throw locked(PASSED_MESSAGE);
}

/** OQC 보류 LOT 을 뺀 나머지 — 다시 판정할 때까지 검사 대기로 둔다. 실적이 정상으로 올리면 검사하지 않고 출하된다. */
export async function lotsNotHeldByOqc(tx: Tx, lotIds: readonly bigint[]): Promise<bigint[]> {
  const standings = await oqcStandings(tx, lotIds);
  return lotIds.filter((lotId) => standings.get(lotId) !== 'HELD');
}
