import { ProductionOrderImportSignal } from '../../planning/production-order/production-order-import-signal';
import { PrismaService } from '../../prisma/prisma.service';
import { AutoWorkOrderRunner, STARTUP_DELAY_MS } from './auto-work-order.runner';

describe('AutoWorkOrderRunner — 엑셀 업로드 알림', () => {
  let signal: ProductionOrderImportSignal;

  beforeEach(() => {
    jest.useFakeTimers();
    signal = new ProductionOrderImportSignal();
  });
  afterEach(() => jest.useRealTimers());

  const runnerOf = (enabled: boolean) => {
    const runner = new AutoWorkOrderRunner(
      enabled,
      {} as PrismaService,
      { acquire: async () => true, release: async () => undefined },
      { run: jest.fn(), cancelForErp: jest.fn() },
      signal,
    );
    const tick = jest.spyOn(runner, 'tick');
    return { runner, tick };
  };

  it('wake 하면 5분을 기다리지 않고 바로 한 회차를 돈다', async () => {
    const { runner, tick } = runnerOf(true);
    tick.mockResolvedValue(0);
    runner.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(tick).toHaveBeenCalledTimes(1);

    signal.imported();
    await jest.advanceTimersByTimeAsync(0);

    expect(tick).toHaveBeenCalledTimes(2);
    await runner.onApplicationShutdown();
  });

  it('회차가 도는 중에 wake 하면 끝난 뒤 바로 한 번 더 돈다', async () => {
    const { runner, tick } = runnerOf(true);
    let finish!: (done: number) => void;
    tick.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))).mockResolvedValue(0);
    runner.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    signal.imported();
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    finish(0);
    await jest.advanceTimersByTimeAsync(0);

    expect(tick).toHaveBeenCalledTimes(2);
    await runner.onApplicationShutdown();
  });

  it('실행기가 꺼져 있으면 wake 해도 돌지 않는다', async () => {
    const { runner, tick } = runnerOf(false);
    runner.onApplicationBootstrap();

    signal.imported();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    expect(tick).not.toHaveBeenCalled();
    await runner.onApplicationShutdown();
  });
});
