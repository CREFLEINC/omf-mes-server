import { Prisma } from '@prisma/client';

import type { IssuedLot } from '../issued-lots';
import { leftoverByLot } from './leftover';

const d = (value: number) => new Prisma.Decimal(value);
const RESIN = 41n;
const OTHER = 42n;
const at = (hour: number) => new Date(`2026-12-10T${String(hour).padStart(2, '0')}:00:00.000Z`);
const bag = (lotId: bigint, over: { held?: number; issuedAt?: number; scannedAt?: number; confirmed?: boolean; itemId?: bigint } = {}): IssuedLot => ({
  lotId, lotNo: `L${lotId}`, itemId: over.itemId ?? RESIN, itemCode: 'R', itemName: 'R', lotTypeCode: 'MATERIAL', uomId: 1n, uomCode: 'KG',
  tally: {
    issued: d(over.held ?? 25), fieldReturn: d(0), warehouseReturn: d(0), stockReturn: d(0), scrapped: d(0), filled: d(0),
    scanned: over.scannedAt !== undefined, confirmed: over.confirmed === true, transferredIn: d(0), transferredOut: d(0),
  },
  lastIssuedAt: at(over.issuedAt ?? 1), lastScannedAt: over.scannedAt === undefined ? null : at(over.scannedAt),
});
const split = (lots: IssuedLot[], surplus: Record<string, number | null>) =>
  Object.fromEntries([...leftoverByLot(lots, (itemId) => {
    const value = surplus[String(itemId)];
    return value === null || value === undefined ? null : d(value);
  })].map(([lotId, qty]) => [String(lotId), qty.toNumber()]));

describe('LOT 마다 남는 양 기본값 (POP 「남은 자재」 · 사용자 결정 2026-12-10)', () => {
  it('소요 30 · 25 kg 봉지 둘 · 남는 20 — 하나만 스캔했으면 스캔 안 한 봉지가 통째 20, 스캔한 봉지 0', () => {
    // 스캔한 봉지가 더 늦게 출고됐어도 스캔 안 한 봉지가 먼저다.
    expect(split([bag(1n, { issuedAt: 2, scannedAt: 3 }), bag(2n, { issuedAt: 1 })], { [String(RESIN)]: 20 })).toEqual({ 1: 0, 2: 20 });
  });

  it('둘 다 스캔했으면 마지막에 스캔한 봉지가 남는 양을 받는다 — 먼저 넣은 봉지는 다 썼다고 본다', () => {
    expect(split([bag(1n, { scannedAt: 5 }), bag(2n, { scannedAt: 3 })], { [String(RESIN)]: 20 })).toEqual({ 1: 20, 2: 0 });
  });

  it('스캔 안 한 봉지가 먼저 통째로 받고(늦게 출고된 것부터) 나머지가 마지막 스캔 봉지로 간다 — 봉지 셋 · 둘 스캔 · 남는 45', () => {
    const lots = [bag(1n, { issuedAt: 5, scannedAt: 6 }), bag(2n, { issuedAt: 4, scannedAt: 7 }), bag(3n, { issuedAt: 3 }), bag(4n, { issuedAt: 1 })];
    expect(split(lots, { [String(RESIN)]: 45 })).toEqual({ 1: 0, 2: 0, 3: 25, 4: 20 });
    expect(split(lots, { [String(RESIN)]: 60 })).toEqual({ 1: 0, 2: 10, 3: 25, 4: 25 });
  });

  it('관리자 투입 확인만 있는 봉지는 투입한 봉지로 보되 스캔한 봉지 뒤다', () => {
    expect(split([bag(1n, { confirmed: true }), bag(2n, { scannedAt: 2, held: 10 })], { [String(RESIN)]: 15 })).toEqual({ 1: 5, 2: 10 });
  });

  it('LOT 마다 남은 양을 넘지 않는다 — 남는 양이 봉지 합보다 크면 봉지 합에서 멈춘다', () => {
    expect(split([bag(1n, { scannedAt: 2 }), bag(2n)], { [String(RESIN)]: 80 })).toEqual({ 1: 25, 2: 25 });
  });

  it('품목마다 따로 나누고, 남는 양을 구할 수 없는 품목(환산 불가)은 값이 없다', () => {
    const lots = [bag(1n), bag(2n, { itemId: OTHER })];
    expect(split(lots, { [String(RESIN)]: 7, [String(OTHER)]: null })).toEqual({ 1: 7 });
  });
});
