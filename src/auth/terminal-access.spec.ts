import type { Request } from 'express';

import type { PrismaService } from '../prisma/prisma.service';
import { noQueryScope } from './terminal-access';
import type { TerminalContext } from './terminal-context';

const terminal = { terminalId: 7n, plantId: 3n, terminalTypeCode: 'POP' } as TerminalContext;
const read = (query: Record<string, unknown>) =>
  noQueryScope({} as PrismaService, { query } as unknown as Request, 'GET /app/terminal-work-counts', terminal);

describe('질의가 없는 단말 API 의 범위', () => {
  it('질의 없이 부르면 통과하고, 무엇이든 실어 오면 401 이다', () => {
    expect(() => read({})).not.toThrow();
    expect(() => read({ plantId: '9' })).toThrow(expect.objectContaining({ status: 401 }));
  });
});
