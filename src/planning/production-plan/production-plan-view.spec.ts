import { Prisma } from '@prisma/client';

import { bottleneckOf } from './production-plan-view';
import { DefaultMap } from './resource-assign';

const operation = (id: bigint, cycleTime: number | null, moldRequired: boolean) => ({
  routing_operation_id: id,
  process_id: id,
  equipment_required: moldRequired,
  mold_required: moldRequired,
  standard_cycle_time_sec: cycleTime === null ? null : new Prisma.Decimal(cycleTime),
});
const mold = (moldActiveCavity: number): DefaultMap => ({ processId: null, equipmentId: null, equipmentLineId: null, moldId: 61n, moldActiveCavity });

/** 계획 행의 병목(사용자 2026-12-02) — C/T 가 아니라 1개당 시간(C/T ÷ 기준 수량)이 가장 긴 공정. */
describe('bottleneckOf', () => {
  it('1개당 시간이 가장 긴 공정이 병목이다 — 사출 20초 · 사용 캐비티 4(5초/개)보다 조립 8초(8초/개)가 느리다', () => {
    const operations = [operation(1n, 20, true), operation(2n, 8, false)];
    expect(bottleneckOf(operations, [mold(4)])).toEqual({ cycleTime: new Prisma.Decimal(8), cycleQty: 1 });
    /* 캐비티 하나만 쓰면 사출이 20초/개로 병목이 된다. */
    expect(bottleneckOf(operations, [mold(1)])).toEqual({ cycleTime: new Prisma.Decimal(20), cycleQty: 1 });
    expect(bottleneckOf(operations, [mold(2)])).toEqual({ cycleTime: new Prisma.Decimal(20), cycleQty: 2 });
  });

  it('C/T 가 빈 공정이 하나라도 있으면 병목을 정하지 않는다', () => {
    expect(bottleneckOf([operation(1n, 20, true), operation(2n, null, false)], [mold(4)])).toBeNull();
  });
});
