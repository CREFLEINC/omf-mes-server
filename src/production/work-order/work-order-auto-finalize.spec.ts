import { addDays, autoFinalizeDue, autoFinalizeOn } from './auto-finalize-date';
import { WorkOrderAutoFinalizeRunner } from './work-order-auto-finalize.runner';

const HANOI = 'Asia/Ho_Chi_Minh';

describe('자동 최종 마감 날짜 판정 (피처 017 T035)', () => {
  it('마감일 + 일수 — 11-27 마감 · 일수 1 → 당일 아님 · 다음 날 맞음, 일수 2 → 11-29', () => {
    const closedAt = new Date('2026-11-27T03:00:00.000Z');
    expect(autoFinalizeOn(closedAt, HANOI, 1)).toBe('2026-11-28');
    expect(autoFinalizeDue(closedAt, HANOI, 1, '2026-11-27')).toBe(false);
    expect(autoFinalizeDue(closedAt, HANOI, 1, '2026-11-28')).toBe(true);
    expect(autoFinalizeDue(closedAt, HANOI, 1, '2026-12-01')).toBe(true);
    expect(autoFinalizeOn(closedAt, HANOI, 2)).toBe('2026-11-29');
  });

  it('Q16·US5-2 일수 0 은 끔 · 마감 전이면 날짜가 없다', () => {
    expect(autoFinalizeOn(new Date('2026-11-27T03:00:00.000Z'), HANOI, 0)).toBeNull();
    expect(autoFinalizeDue(new Date('2026-11-27T03:00:00.000Z'), HANOI, 0, '2027-01-01')).toBe(false);
    expect(autoFinalizeOn(null, HANOI, 2)).toBeNull();
  });

  it('시간대 경계 — UTC 17시 전후(하노이 자정)로 현지 마감일이 갈린다', () => {
    expect(autoFinalizeOn(new Date('2026-11-27T16:59:00.000Z'), HANOI, 1)).toBe('2026-11-28');
    expect(autoFinalizeOn(new Date('2026-11-27T17:00:00.000Z'), HANOI, 1)).toBe('2026-11-29');
  });

  it('달력 날짜 더하기 — 달·해를 넘는다', () => {
    expect(addDays('2026-11-29', 3)).toBe('2026-12-02');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('자동 최종 마감 러너 — 공장마다 현지 날짜가 바뀐 뒤 한 번 (피처 017 T038·FR-023)', () => {
  /** 공장 1(하노이)에 3일 전 마감된 W/O 11 하나. 최종 마감은 늘 실패(승인 대기 정정)한다. */
  const setup = (transaction: jest.Mock = jest.fn().mockRejectedValue(new Error('승인 대기 정정'))) => {
    const prisma = {
      plant: { findMany: jest.fn().mockResolvedValue([{ plant_id: 1n, timezone_code: HANOI }]) },
      operation_policy: { findMany: jest.fn().mockResolvedValue([]) },
      work_order: { findMany: jest.fn().mockResolvedValue([{ work_order_id: 11n, closed_at: new Date('2026-11-25T03:00:00.000Z') }]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: transaction,
      work_order_auto_finalize_attempt: { upsert: jest.fn().mockResolvedValue({}) },
    };
    const finalizer = { finalizeWithin: jest.fn(), repickReceivers: jest.fn().mockResolvedValue(undefined) };
    const runner = new WorkOrderAutoFinalizeRunner(true, prisma as never, { acquire: async () => true, release: async () => undefined }, finalizer);
    return { prisma, runner, finalizer };
  };
  const NOW = new Date('2026-11-29T05:00:00.000Z');

  it('Q16·US5-3 건너뛴 W/O 를 같은 날 다음 회차에 다시 시도하지 않고, 현지 날짜가 바뀌면 다시 본다', async () => {
    const { prisma, runner } = setup();
    await runner.tick(new Date('2026-11-29T05:00:00.000Z'));
    await runner.tick(new Date('2026-11-29T05:01:00.000Z'));
    // 하노이 23:59 도 같은 날(11-29)이다.
    await runner.tick(new Date('2026-11-29T16:59:00.000Z'));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.work_order.findMany).toHaveBeenCalledTimes(1);
    // 하노이 자정(UTC 17시)을 넘으면 다시 돈다.
    await runner.tick(new Date('2026-11-29T17:00:00.000Z'));
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('Q16 다시 띄운 러너(새 인스턴스)는 첫 회차에 그날 한 번 돈다', async () => {
    const first = setup();
    await first.runner.tick(new Date('2026-11-29T05:00:00.000Z'));
    const second = setup();
    await second.runner.tick(new Date('2026-11-29T05:01:00.000Z'));
    expect(second.prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('Q16 리스를 못 잡은 회차는 그 공장을 기억하지 않는다 — 다음 회차에 그날 돈다', async () => {
    const { prisma } = setup();
    let lease = false;
    const runner = new WorkOrderAutoFinalizeRunner(true, prisma as never,
      { acquire: async () => lease, release: async () => undefined }, { finalizeWithin: jest.fn(), repickReceivers: jest.fn() });
    expect(await runner.tick(new Date('2026-11-29T05:00:00.000Z'))).toBe(0);
    expect(prisma.work_order.findMany).not.toHaveBeenCalled();
    lease = true;
    await runner.tick(new Date('2026-11-29T05:01:00.000Z'));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('건너뛴 W/O 는 마지막 시도를 회차 시각으로 덮어쓴다 — 예상 못 한 오류는 ERROR · 문구', async () => {
    const { prisma, runner } = setup();
    await runner.tick(NOW);
    const data = { attempted_at: NOW, result_code: 'ERROR', reason_codes: [], error_message: '승인 대기 정정' };
    expect(prisma.work_order_auto_finalize_attempt.upsert).toHaveBeenCalledWith({ where: { work_order_id: 11n }, create: { work_order_id: 11n, ...data }, update: data });
  });

  it('다른 작업이 잡고 있어 건너뛴 W/O 는 LOCKED', async () => {
    const { prisma, runner } = setup(jest.fn().mockResolvedValue(null));
    expect(await runner.tick(NOW)).toBe(0);
    expect(prisma.work_order_auto_finalize_attempt.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ result_code: 'LOCKED' }) }));
  });

  it('최종 마감되면 시도를 남기지 않는다 — 뒤따른 피킹 다시 내기가 실패해도 마감한 건수에 든다', async () => {
    const { prisma, runner, finalizer } = setup(jest.fn().mockResolvedValue([]));
    finalizer.repickReceivers.mockRejectedValue(new Error('피킹 실패'));
    expect(await runner.tick(NOW)).toBe(1);
    expect(prisma.work_order_auto_finalize_attempt.upsert).not.toHaveBeenCalled();
  });

  it('시도 기록이 실패해도 회차는 이어 간다', async () => {
    const { prisma, runner } = setup();
    prisma.work_order_auto_finalize_attempt.upsert.mockRejectedValue(new Error('기록 실패'));
    await expect(runner.tick(NOW)).resolves.toBe(0);
  });
});
