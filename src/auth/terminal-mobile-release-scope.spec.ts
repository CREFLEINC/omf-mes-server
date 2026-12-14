import type { Request } from 'express';

import { TERMINAL_MOBILE_RELEASE_OPERATIONS, assertTerminalMobileReleaseScope } from './terminal-mobile-release-scope';

const LATEST = 'GET /app/mobile-releases/latest';
const APK = 'GET /app/mobile-releases/latest/apk';

describe('모바일 릴리스 단말 범위', () => {
  it('두 경로는 MOBILE 만', () => {
    expect(TERMINAL_MOBILE_RELEASE_OPERATIONS).toEqual({ [LATEST]: ['MOBILE'], [APK]: ['MOBILE'] });
    const request = { query: {} } as Request;
    for (const key of [LATEST, APK]) {
      expect(() => assertTerminalMobileReleaseScope(request, key)).not.toThrow();
    }
  });

  it('질의를 실으면 막는다', () => {
    const request = { query: { x: '1' } } as unknown as Request;
    for (const key of [LATEST, APK]) {
      expect(() => assertTerminalMobileReleaseScope(request, key)).toThrow(expect.objectContaining({ status: 401 }));
    }
  });
});
