import { startDbWaitLog } from './db-wait-log';

describe('DB 연결 기다림 기록', () => {
  let lines: Record<string, unknown>[];
  let stop: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    lines = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      lines.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      return true;
    });
  });

  afterEach(() => {
    stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('연결이 모자란 동안에는 하나만 기다리고, 그 기다림이 끝난 분에 센다', async () => {
    const release: (() => void)[] = [];
    const ping = jest.fn(() => new Promise<void>((resolve) => { release.push(resolve); }));
    stop = startDbWaitLog(ping, {});

    await jest.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(1);
    expect(lines[0]).toMatchObject({ type: 'db_wait', count: 0, waiting: true });

    release[0]();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(lines[1]).toMatchObject({ count: 1, errors: 0, waiting: true });
    expect(lines[1].max).toBeGreaterThanOrEqual(60_000 - 5_000);
  });

  it('질의가 실패해도 멈추지 않고 errors 로 센다', async () => {
    stop = startDbWaitLog(() => Promise.reject(new Error('P2024')), {});

    await jest.advanceTimersByTimeAsync(60_000);
    expect(lines[0]).toMatchObject({ count: lines[0].errors, waiting: false });
    expect(lines[0].errors).toBeGreaterThan(5);
  });
});
