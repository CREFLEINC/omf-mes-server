import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * 서버가 「지금」으로 정하는 날짜(채번 기간 키·업무일 기본값)는 공장(또는 현장) 날짜다 — 서버 TZ 는 UTC 라
 * `new Date().toISOString().slice(0, 10)` 은 하노이 00:00–07:00 에 «전날»이 된다(12-13 전 과정 점검 S-1).
 */
const SRC = join(__dirname, '..', '..');
const UTC_TODAY = /new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/;
/** 공지는 공장에 매이지 않아 UTC 로 둔다(되돌림 §Y-4). */
const ALLOWED = new Set(['app/notice/notice.service.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('서버 「오늘」은 UTC 날짜가 아니다', () => {
  it('src 에 `new Date().toISOString().slice(0, 10)` 이 없다', () => {
    const found = sources(SRC)
      .map((path) => relative(SRC, path))
      .filter((path) => !ALLOWED.has(path) && UTC_TODAY.test(readFileSync(join(SRC, path), 'utf8')));
    expect(found).toEqual([]);
  });
});
