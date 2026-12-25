import { HttpStatus } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { ContractException, ERROR_CODE, field, one } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { TOKEN_TYPE } from './session-resolver.service';
import { TerminalContext } from './terminal-context';

/**
 * `Authorization: Bearer <단말 토큰>` → `terminal_id`.
 *
 * `AuthenticationGuard` 는 FR-004 에서 선정한 단말 조회 경로에 한해 이 값을 인증한다.
 * 단말 컨텍스트는 계정 세션과 분리하고, 권한은 허용 경로와 DB 자원 범위로 제한한다.
 *
 * 헤더가 없으면 `null` 이다. 온 경우에 서명·종류·행 존재·`is_active`·
 * `token_version` 을 검사한다. 이 함수의 오류는 호출부 계약에 따라 처리하며,
 * `AuthenticationGuard` 는 인증 실패를 401로 변환한다.
 */
const BEARER = /^Bearer\s+(\S+)$/;
/** `terminal.service.ts:215` 가 서명해 넣는 클레임 셋. */
interface TerminalTokenClaims {
  sub: number;
  typ: string;
  tv: number;
  /** 서명 시각(초) — 다른 기기에서 다시 받은 토큰인지 가른다. */
  iat?: number;
  terminalCode?: string;
  plantId?: number;
}
export async function resolveTerminalId(jwt: JwtService, prisma: PrismaService, request: Request): Promise<bigint | null> {
  const terminal = await resolveTerminalContext(jwt, prisma, request);
  return terminal?.terminalId ?? null;
}

/** 헤더의 단말 토큰 글자. 없거나 모양이 틀리면 `null` — 그 판정은 `resolveTerminalContext` 가 한다. */
export function bearerToken(request: Request): string | null {
  return BEARER.exec(request.headers.authorization?.trim() ?? '')?.[1] ?? null;
}

export async function resolveTerminalContext(jwt: JwtService, prisma: PrismaService, request: Request): Promise<TerminalContext | null> {
  const raw = request.headers.authorization;
  if (raw === undefined || raw.trim() === '') return null;
  const matched = BEARER.exec(raw.trim());
  if (matched === null) throw invalidToken();
  const claims = await jwt.verifyAsync<TerminalTokenClaims>(matched[1]).catch(() => {
    throw invalidToken();
  });
  // ⛔ 종류를 본다 — 세션 쿠키와 같은 비밀키라 종류가 없으면 계정 토큰이 단말로 풀린다.
  if (claims.typ !== TOKEN_TYPE.TERMINAL || !Number.isSafeInteger(claims.sub) || claims.sub <= 0
    || !Number.isSafeInteger(claims.tv)) throw invalidToken();
  const terminal = await prisma.terminal.findUnique({
    where: { terminal_id: BigInt(claims.sub) },
    select: { terminal_id: true, terminal_code: true, plant_id: true, terminal_type_code: true,
      equipment_id: true, warehouse_id: true, is_active: true, token_version: true, token_issued_at: true,
      terminal_extra_warehouse: { select: { warehouse_id: true } } },
  });
  if (terminal === null) throw invalidToken();
  if (!terminal.is_active) throw rejected(terminalInactive(terminal.terminal_code));
  // 재발급이 `token_version` 을 올린다 — 옛 기기의 토큰은 여기서 끊긴다(공유계약 F-4).
  if (terminal.token_version !== claims.tv) {
    // `iat` 은 초를 버린 서명 시각이고 발급 시각은 서명 직전이다 — 같은 초 안이면 이 토큰 자신의 발급이라 1초를 띄운다.
    const reissuedAt = terminal.token_issued_at !== null && claims.iat !== undefined
      && terminal.token_issued_at.getTime() >= (claims.iat + 1) * 1000 ? terminal.token_issued_at : null;
    throw rejected(await tokenReissued(prisma, terminal.terminal_code, terminal.plant_id, reissuedAt));
  }
  if ((claims.terminalCode !== undefined && claims.terminalCode !== terminal.terminal_code)
    || (claims.plantId !== undefined && claims.plantId !== Number(terminal.plant_id))) throw invalidToken();
  return {
    terminalId: terminal.terminal_id,
    terminalCode: terminal.terminal_code,
    plantId: terminal.plant_id,
    terminalTypeCode: terminal.terminal_type_code,
    equipmentId: terminal.equipment_id,
    warehouseId: terminal.warehouse_id,
    // 기본 창고가 비면 나머지도 보지 않는다 — `assignedWarehouses`(단말 관리)와 같은 규칙.
    assignedWarehouseIds: terminal.warehouse_id === null ? []
      : [terminal.warehouse_id, ...terminal.terminal_extra_warehouse.map((extra) => extra.warehouse_id)],
    tokenVersion: terminal.token_version,
  };
}

/** 만료·위조는 가르지 않는다 — 서명이 틀린 토큰에 단말 사정을 알려 주지 않는다. */
function invalidToken() {
  return one(field('Authorization', ERROR_CODE.INVALID, '단말 토큰이 유효하지 않습니다 — 재발급이 필요합니다.'));
}

/**
 * 서명은 맞는데 단말 쪽 사정으로 끊긴 토큰. 이 함수의 다른 호출부에는 지금처럼 400 `INVALID` 로 나가고,
 * 인증 가드만 `screen` 의 401 로 까닭을 내보낸다 — 「로그인이 필요합니다」로는 현장이 할 일을 모른다(사용자 결정 2026-12-16).
 */
export class TerminalTokenRejected extends ContractException {
  constructor(readonly screen: ContractException) {
    super(HttpStatus.BAD_REQUEST, invalidToken().errors);
  }
}

function rejected(screen: ContractException): TerminalTokenRejected {
  return new TerminalTokenRejected(screen);
}

function screenError(code: string, message: string): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code, message }]);
}

function terminalInactive(terminalCode: string): ContractException {
  return screenError(ERROR_CODE.TERMINAL_INACTIVE,
    `사용 중지된 단말입니다(${terminalCode}). 관리웹 시스템 관리 › 단말 관리에서 사용으로 바꾸세요.`);
}

/** 발급 시각은 그 공장 현지 시각이다 — 현장이 누가 언제 받았는지 찾게. 유형 변경처럼 발급 없이 세대가 오른 때는 시각을 뺀다. */
async function tokenReissued(prisma: PrismaService, terminalCode: string, plantId: bigint, reissuedAt: Date | null): Promise<ContractException> {
  if (reissuedAt === null) {
    return screenError(ERROR_CODE.TERMINAL_TOKEN_REISSUED,
      `단말 토큰이 바뀌어 이 기기의 등록이 풀렸습니다(${terminalCode}). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.`);
  }
  const plant = await prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
  const at = new Intl.DateTimeFormat('sv-SE', { timeZone: plant?.timezone_code ?? 'UTC', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(reissuedAt);
  return screenError(ERROR_CODE.TERMINAL_TOKEN_REISSUED,
    `${at}에 토큰을 다시 받아 이 기기의 등록이 풀렸습니다(${terminalCode}). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.`);
}
