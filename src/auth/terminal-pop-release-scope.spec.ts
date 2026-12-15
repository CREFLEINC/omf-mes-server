import type { Request } from 'express';

import { TERMINAL_POP_RELEASE_OPERATIONS, assertTerminalPopReleaseScope } from './terminal-pop-release-scope';

const LATEST = 'GET /app/pop-releases/latest';
const INSTALLER = 'GET /app/pop-releases/latest/installer';

describe('POP 릴리스 단말 범위', () => {
  it('두 경로는 POP 만', () => {
    expect(TERMINAL_POP_RELEASE_OPERATIONS).toEqual({ [LATEST]: ['POP'], [INSTALLER]: ['POP'] });
  });

  it('질의를 실으면 막는다', () => {
    const request = { query: { x: '1' } } as unknown as Request;
    for (const key of [LATEST, INSTALLER]) {
      expect(() => assertTerminalPopReleaseScope(request, key)).toThrow(expect.objectContaining({ status: 401 }));
      expect(() => assertTerminalPopReleaseScope({ query: {} } as Request, key)).not.toThrow();
    }
  });
});
