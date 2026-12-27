import { HttpStatus, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

import { ContractException, ERROR_CODE } from '../common/errors';
import type { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';

export const TERMINAL_ACCESS = 'auth:terminal-access';

export type TerminalType = 'POP' | 'MOBILE' | 'TRACKING_SYSTEM';

/** 그 단말이 이 요청의 자원까지 볼 수 있는가 — 아니면 던진다. `key` 는 `@Contract` 에 적은 오퍼레이션이다. */
export type TerminalScope = (
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
) => Promise<void> | void;

export interface TerminalAccessRule {
  types: readonly TerminalType[];
  scope: TerminalScope | null;
}

/**
 * 단말 토큰으로도 부를 수 있는 API — 단말 유형과 자원 범위를 핸들러 옆에 적는다. 달지 않은 API 는 로그인한 계정만 부른다.
 * 범위를 서비스가 스스로 거는 API 만 `scope` 에 `null` 을 적는다.
 */
export const TerminalAccess = (types: readonly TerminalType[], scope: TerminalScope | null): MethodDecorator =>
  SetMetadata(TERMINAL_ACCESS, { types, scope } satisfies TerminalAccessRule);

/** 질의가 없는 API — 범위는 단말 토큰(공장·창고·설비·공정)이 정하므로 남의 공장을 묻는 칸을 실어 오면 막는다. */
export const noQueryScope: TerminalScope = (_prisma, request) => {
  if (Object.keys(request.query).length > 0) throw outOfTerminalScope();
};

export function outOfTerminalScope(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '단말 인증 범위 밖입니다.' },
  ]);
}
