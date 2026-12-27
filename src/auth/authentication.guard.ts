import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { contractOperationOf } from '../common/contract';
import { ContractException, ERROR_CODE, messageLocale } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { AuthCache } from './auth-cache';
import { readSessionCookie } from './session-cookie';
import { SessionResolver, attachSession } from './session-resolver.service';
import { Session } from './session.types';
import { TERMINAL_ACCESS, TerminalAccessRule, TerminalScope, TerminalType } from './terminal-access';
import { TerminalContext, attachTerminal } from './terminal-context';
import { TERMINAL_READ_OPERATIONS, assertTerminalReadScope } from './terminal-read-policy';
import { TERMINAL_PRODUCTION_OPERATIONS, assertTerminalProductionScope } from './terminal-production-scope';
import { TERMINAL_INVENTORY_OPERATIONS, assertTerminalInventoryScope } from './terminal-inventory-scope';
import { TERMINAL_LOGISTICS_OPERATIONS, assertTerminalLogisticsScope } from './terminal-logistics-scope';
import { TERMINAL_QUALITY_READ_OPERATIONS, assertTerminalQualityReadScope } from './terminal-quality-read-scope';
import { TERMINAL_QUALITY_WRITE_OPERATIONS, assertTerminalQualityWriteScope } from './terminal-quality-write-scope';
import { TERMINAL_MOBILE_PRODUCTION_OPERATIONS, assertTerminalMobileProductionScope } from './terminal-mobile-production-scope';
import { TERMINAL_LOT_WRITE_OPERATIONS, assertTerminalLotWriteScope } from './terminal-lot-write-scope';
import { TERMINAL_MATERIAL_LOT_OPERATIONS, assertTerminalMaterialLotScope } from './terminal-material-lot-scope';
import { TERMINAL_MATERIAL_RETURN_OPERATIONS, assertTerminalMaterialReturnScope } from './terminal-material-return-scope';
import { TERMINAL_INSPECTION_SHEET_OPERATIONS, assertTerminalInspectionSheetScope } from './terminal-inspection-sheet-scope';
import { withRequestWarehouse } from './terminal-request-warehouse';
import { TerminalTokenRejected, bearerToken, resolveTerminalContext } from './terminal-token';
import { TERMINAL_ACCESSIBLE_SCREENS_OPERATION, TERMINAL_REGISTRATION_OPERATION } from './terminal-registration-operation';
import { wrongTerminalType } from './terminal-type-denied';

/**
 * 인증 없이 도는 오퍼레이션. **로그인 하나뿐이다.**
 *
 * ⛔ 로그인을 면제하지 않으면 순환이다 — 권한은 세션에서 나오는데 세션은 로그인이 만든다.
 * 요구서 §3 이 `POST /app/sessions` 를 `W-CO-01`(계정 로그인) 화면에 걸어 두었으나,
 * 그것은 «화면»이 그 경로를 부른다는 뜻이지 권한을 요구한다는 뜻이 아니다.
 */
const ANONYMOUS = new Set(['POST /app/sessions']);

/**
 * 계약에 묶인 오퍼레이션은 세션이 있어야 돈다.
 *
 * ⛔ 계약 검증 가드 «앞»에 선다. 뒤에 서면 인증 안 된 호출자가 401 대신 400 과 함께
 * 계약 스키마의 생김새를 돌려받는다.
 *
 * 단말 토큰은 핸들러에 `@TerminalAccess` 를 단 오퍼레이션과 그 자원 범위에만 허용한다. 관리자·미등록 경로는 세션 전용이다.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly resolver: SessionResolver,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly cache: AuthCache,
  ) {}

  private resolveSession(request: Request): Promise<Session | null> {
    const load = () => this.resolver.resolve(request);
    const token = readSessionCookie(request.headers.cookie);
    return token ? this.cache.sessions.resolve(token, load) : load();
  }

  private resolveTerminal(request: Request): Promise<TerminalContext | null> {
    const load = () => resolveTerminalContext(this.jwt, this.prisma, request);
    const token = bearerToken(request);
    return token === null ? load() : this.cache.terminals.resolve(token, load);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Forward-only device navigation: a POP may read only its own current generation.
    if (this.reflector.get<boolean>(TERMINAL_ACCESSIBLE_SCREENS_OPERATION, context.getHandler())) {
      const request = context.switchToHttp().getRequest<Request>();
      if (!request.headers.authorization) throw loginRequired();
      let terminal;
      try {
        terminal = await this.resolveTerminal(request);
      } catch (error) {
        if (!(error instanceof ContractException)) throw error;
        throw terminalRejection(error);
      }
      const pathId = request.params.terminalId;
      const ownPathId = typeof pathId === 'string' && /^[1-9]\d*$/.test(pathId)
        && BigInt(pathId) === terminal?.terminalId;
      if (!terminal || terminal.terminalTypeCode !== 'POP' || terminal.tokenVersion === undefined
        || !ownPathId) {
        throw loginRequired();
      }
      attachTerminal(request, terminal);
      return true;
    }
    // This forward-only registration mutation is not in the read-only contract
    // copy. It must still have the same global authentication boundary.
    if (this.reflector.get<boolean>(TERMINAL_REGISTRATION_OPERATION, context.getHandler())) {
      const request = context.switchToHttp().getRequest<Request>();
      if (!request.headers.authorization) throw loginRequired();
      let terminal;
      try {
        terminal = await this.resolveTerminal(request);
      } catch (error) {
        if (!(error instanceof ContractException)) throw error;
        throw terminalRejection(error);
      }
      if (!terminal || !['MOBILE', 'POP'].includes(terminal.terminalTypeCode)
        || terminal.tokenVersion === undefined) throw loginRequired();
      attachTerminal(request, terminal);
      return true;
    }
    const key = contractOperationOf(this.reflector, context.getHandler());
    // 계약에 묶이지 않은 자리(헬스체크 등)는 이 가드의 대상이 아니다.
    if (!key || ANONYMOUS.has(key)) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const session = await this.resolveSession(request);
    if (session) {
      attachSession(request, session);
      return true;
    }

    const rule = this.reflector.get<TerminalAccessRule | undefined>(TERMINAL_ACCESS, context.getHandler()) ?? listedRule(key);
    if (!rule || !request.headers.authorization) throw loginRequired();
    let terminal;
    try {
      terminal = await this.resolveTerminal(request);
    } catch (error) {
      if (!(error instanceof ContractException)) throw error;
      throw terminalRejection(error);
    }
    if (!terminal) throw loginRequired();
    if (!(rule.types as readonly string[]).includes(terminal.terminalTypeCode)) {
      throw wrongTerminalType(key, rule.types, terminal.terminalTypeCode, messageLocale(request.headers['accept-language']));
    }
    terminal = withRequestWarehouse(terminal, request.headers['x-warehouse-id']);
    await rule.scope?.(this.prisma, request, key, terminal);
    attachTerminal(request, terminal);
    return true;
  }
}

/** 아직 핸들러 옆(`@TerminalAccess`)으로 옮기지 않은 표 — 앞의 것이 이긴다. 새 API 는 여기에 더하지 않는다. */
const LISTED: ReadonlyArray<readonly [Readonly<Record<string, readonly TerminalType[]>>, TerminalScope]> = [
  [TERMINAL_LOGISTICS_OPERATIONS, assertTerminalLogisticsScope],
  [TERMINAL_QUALITY_READ_OPERATIONS, assertTerminalQualityReadScope],
  [TERMINAL_READ_OPERATIONS, assertTerminalReadScope],
  [TERMINAL_PRODUCTION_OPERATIONS, assertTerminalProductionScope],
  [TERMINAL_INVENTORY_OPERATIONS, assertTerminalInventoryScope],
  [TERMINAL_QUALITY_WRITE_OPERATIONS, assertTerminalQualityWriteScope],
  [TERMINAL_MOBILE_PRODUCTION_OPERATIONS, assertTerminalMobileProductionScope],
  [TERMINAL_LOT_WRITE_OPERATIONS, assertTerminalLotWriteScope],
  [TERMINAL_INSPECTION_SHEET_OPERATIONS, assertTerminalInspectionSheetScope],
  [TERMINAL_MATERIAL_LOT_OPERATIONS, assertTerminalMaterialLotScope],
  [TERMINAL_MATERIAL_RETURN_OPERATIONS, assertTerminalMaterialReturnScope],
];

function listedRule(key: string): TerminalAccessRule | undefined {
  const found = LISTED.find(([types]) => types[key] !== undefined);
  return found && { types: found[0][key], scope: found[1] };
}

/** 서명은 맞는데 단말 사정(다른 기기에서 재발급 · 사용 중지)으로 끊긴 토큰은 그 까닭을, 그 밖은 「로그인이 필요합니다」를 낸다. */
function terminalRejection(error: ContractException): ContractException {
  return error instanceof TerminalTokenRejected ? error.screen : loginRequired();
}

export function loginRequired(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '로그인이 필요합니다.' },
  ]);
}
