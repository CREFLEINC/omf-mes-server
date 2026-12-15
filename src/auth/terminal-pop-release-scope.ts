import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

import { ContractException, ERROR_CODE } from '../common/errors';

export const TERMINAL_POP_RELEASE_OPERATIONS: Readonly<Record<string, readonly 'POP'[]>> = {
  'GET /app/pop-releases/latest': ['POP'],
  'GET /app/pop-releases/latest/installer': ['POP'],
};

export function assertTerminalPopReleaseScope(request: Request, key: string): void {
  if (!(key in TERMINAL_POP_RELEASE_OPERATIONS) || Object.keys(request.query).length > 0) {
    throw new ContractException(HttpStatus.UNAUTHORIZED, [
      { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '단말 인증 범위 밖입니다.' },
    ]);
  }
}
