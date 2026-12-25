import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE, field, one } from '../../common/errors';
import { LotOqcRefillBlockedCode, RefillSource, RefillTarget, lotOqcRefillSources } from './lot-oqc-refill-facts';

/** 계약 `LotOqcRefillInput`. */
export interface LotOqcRefillInput {
  sourceLotId: number;
  sourceLocationId?: number;
  qty: number;
}

/** 자리와 수량이 정해진 채우기 한 줄. */
export interface LotOqcRefill {
  lotId: bigint;
  lotNo: string;
  locationId: bigint;
  qty: Prisma.Decimal;
}

/** 계약 `LotOqcRefill` — 가져온 LOT 별 합계. */
export interface LotOqcRefillView {
  sourceLotId: number;
  sourceLotNo: string;
  qty: number;
}

const BLOCKED_REASON: Readonly<Record<LotOqcRefillBlockedCode, string>> = {
  SAME_LOT: '지금 판정하는 LOT 입니다.',
  NOT_PRODUCTION_LOT: '생산 LOT 이 아닙니다.',
  DIFFERENT_ITEM: '품목이 다릅니다.',
  OQC_NOT_ACCEPTED: 'OQC 합격 LOT 이 아닙니다.',
  LOT_NOT_NORMAL: '정상 상태가 아닙니다.',
  LOT_ON_HOLD: '보류 중입니다.',
  LOT_RESERVED: '남은 재고가 모두 다른 작업에 잡혀 있습니다.',
  IN_TRANSIT: '창고로 이동 중입니다.',
  NO_STOCK: '재고가 없습니다.',
  WAREHOUSE_NOT_ALLOWED: '다른 창고에 있습니다.',
};

/** 재고를 읽지 않고 알 수 있는 것 — 합계는 뺀 수량까지다. */
export function lotOqcRefillInputs(refills: readonly LotOqcRefillInput[] | undefined, removedQty: Prisma.Decimal | null): readonly LotOqcRefillInput[] {
  const inputs = refills ?? [];
  const total = inputs.reduce((sum, row) => sum.plus(row.qty), new Prisma.Decimal(0));
  if (total.gt(removedQty ?? 0)) {
    throw one(field('refills', ERROR_CODE.RANGE, `채울 수량은 뺀 수량(${(removedQty ?? new Prisma.Decimal(0)).toString()})을 넘을 수 없습니다.`));
  }
  return inputs;
}

/** 가져올 LOT 을 지금 재고로 다시 확인하고 자리를 정한다 — 조회(`:refill-candidates`)와 같은 사실을 읽는다. ⛔ LOT 과 잔액을 잠근 뒤에 부른다. */
export async function lotOqcRefillsWithin(tx: Prisma.TransactionClient, target: RefillTarget, inputs: readonly LotOqcRefillInput[]): Promise<LotOqcRefill[]> {
  if (inputs.length === 0) return [];
  const sources = new Map((await lotOqcRefillSources(tx, target, { lotIds: inputs.map((row) => BigInt(row.sourceLotId)) })).map((row) => [row.lotId, row]));
  const seen = new Set<string>();
  return inputs.map((input, index) => {
    const source = sources.get(BigInt(input.sourceLotId));
    if (source === undefined) throw one(field(`refills[${index}].sourceLotId`, ERROR_CODE.INVALID, '이 공장의 LOT 이 아닙니다.'));
    const refuse = (code: string, reason: string) =>
      new ConflictException('user', `LOT ${source.lotNo} 에서 제품을 가져올 수 없습니다. ${reason}`, { code, conflictingLotId: input.sourceLotId });
    if (source.blocked !== null) throw refuse(source.blocked, BLOCKED_REASON[source.blocked]);
    const location = sourceLocation(source, input, index);
    const key = `${source.lotId}:${location.locationId}`;
    if (seen.has(key)) throw one(field(`refills[${index}]`, 'DUPLICATE', '같은 LOT 의 같은 자리는 한 번만 넣을 수 있습니다.'));
    seen.add(key);
    if (location.availableQty.lt(input.qty)) throw refuse('REFILL_QTY_EXCEEDED', `그 자리에서 가져올 수 있는 수량은 ${location.availableQty.toString()} 입니다.`);
    return { lotId: source.lotId, lotNo: source.lotNo, locationId: location.locationId, qty: new Prisma.Decimal(input.qty) };
  });
}

function sourceLocation(source: RefillSource, input: LotOqcRefillInput, index: number) {
  const name = `refills[${index}].sourceLocationId`;
  if (input.sourceLocationId === undefined) {
    if (source.locations.length > 1) throw one(field(name, ERROR_CODE.REQUIRED, `LOT ${source.lotNo} 이 여러 자리에 있습니다. 가져올 자리를 고르세요.`));
    return source.locations[0];
  }
  const found = source.locations.find((row) => row.locationId === BigInt(input.sourceLocationId as number));
  if (found === undefined) throw one(field(name, ERROR_CODE.INVALID, `LOT ${source.lotNo} 에서 제품을 가져올 수 있는 자리가 아닙니다.`));
  return found;
}

export function refillViews(refills: readonly LotOqcRefill[]): LotOqcRefillView[] {
  const views = new Map<bigint, LotOqcRefillView>();
  for (const row of refills) {
    const qty = row.qty.plus(views.get(row.lotId)?.qty ?? 0).toNumber();
    views.set(row.lotId, { sourceLotId: Number(row.lotId), sourceLotNo: row.lotNo, qty });
  }
  return [...views.values()];
}
