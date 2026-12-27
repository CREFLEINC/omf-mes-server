import { execFileSync } from 'node:child_process';

/** 전체 e2e 와 겹치면 둘 다 느려지는 것 — 화면 저장소 시험(vitest)·다른 폴더의 jest·부하 시험(`scripts/load`). */
const HEAVY = [/\/jest\/bin\/jest\.js(\s|$)/, /\/vitest\.mjs(\s|$)/, /scripts\/load\/[\w-]+\.mjs(\s|$)/];

interface RunScope {
  testPathPattern: string;
  nonFlagArgs: string[];
}

/**
 * 전체 e2e 는 다른 무거운 시험이 돌고 있으면 시작하지 않는다. 겹치면 파일 하나가 10배까지 느려지고(2026-12-27 실측 전체 13분 · 겹치면 28분),
 * 트랜잭션 5초·시험 30초 제한을 넘겨 멀쩡한 시험이 떨어진다.
 * 파일을 골라 돌릴 때는 막지 않는다 — 여러 작업 폴더에서 늘 함께 돈다.
 */
export function assertMachineQuiet(scope: RunScope): void {
  if (scope.testPathPattern !== '' || scope.nonFlagArgs.length > 0 || process.env.E2E_ALLOW_BUSY === '1') return;

  const running = heavyProcesses();
  if (running.length === 0) return;
  throw new Error(
    `다른 무거운 시험이 돌고 있어 전체 e2e 를 시작하지 않았습니다.\n` +
      `  ${running.join('\n  ')}\n` +
      `끝난 뒤 다시 돌리세요. 그래도 지금 돌리려면: E2E_ALLOW_BUSY=1 pnpm run test:e2e`,
  );
}

function heavyProcesses(): string[] {
  const lines = execFileSync('ps', ['-axo', 'pid=,etime=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
  return lines.flatMap((line) => {
    const [, pid, elapsed, command] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    // 명령 글자를 품은 셸이 아니라 node 로 도는 것만 본다.
    if (command === undefined || Number(pid) === process.pid || !/^(\S*\/)?node\s/.test(command)) return [];
    return HEAVY.some((pattern) => pattern.test(command)) ? [`pid ${pid} · ${elapsed} 째 · ${command.slice(0, 140)}`] : [];
  });
}
