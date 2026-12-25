import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { ContractException } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { TOKEN_TYPE } from './session-resolver.service';
import { TerminalTokenRejected, resolveTerminalId } from './terminal-token';

const SECRET = 'terminal-token-spec-secret-32자리이상을-채운다';
const TERMINAL_ID = 77;

const jwt = new JwtService({ secret: SECRET });

function prismaOf(row: { is_active: boolean; token_version: number; token_issued_at?: Date } | null): PrismaService {
  return {
    terminal: {
      findUnique: () => Promise.resolve(row === null ? null
        : { terminal_id: BigInt(TERMINAL_ID), terminal_code: 'POP-ASM-001', plant_id: 3n, token_issued_at: null, terminal_extra_warehouse: [], ...row }),
    },
    plant: { findUnique: () => Promise.resolve({ timezone_code: 'Asia/Ho_Chi_Minh' }) },
  } as unknown as PrismaService;
}

/** 인증 가드가 내보낼 401 — 다른 호출부에는 지금처럼 400 INVALID 로 나간다. */
function screenOf(error: ContractException): { status: number; code: string; message: string } {
  expect(error).toBeInstanceOf(TerminalTokenRejected);
  const { screen } = error as TerminalTokenRejected;
  return { status: screen.getStatus(), code: screen.errors[0].code, message: screen.errors[0].message };
}

function requestOf(token: string | undefined): Request {
  return { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } } as Request;
}

async function rejection(promise: Promise<unknown>): Promise<ContractException> {
  const caught = await promise.catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(ContractException);
  return caught as ContractException;
}

describe('resolveTerminalId', () => {
  it('종류가 session 인 토큰이면 400 INVALID', async () => {
    // 설계 미정 — 문의 054
    const token = await jwt.signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.SESSION, tv: 1 });
    const error = await rejection(
      resolveTerminalId(jwt, prismaOf({ is_active: true, token_version: 1 }), requestOf(token)),
    );
    expect(error.errors).toEqual([
      expect.objectContaining({ field: 'Authorization', code: 'INVALID' }),
    ]);
    expect(error.getStatus()).toBe(400);
  });

  it('token_version 이 어긋나면 400 INVALID — 가드에는 다른 기기에서 다시 받은 시각을 공장 현지 시각으로 알린다(사용자 2026-12-16)', async () => {
    const token = await jwt.signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.TERMINAL, tv: 1, iat: Date.UTC(2026, 11, 15, 2, 0) / 1000 });
    const error = await rejection(resolveTerminalId(jwt,
      prismaOf({ is_active: true, token_version: 2, token_issued_at: new Date(Date.UTC(2026, 11, 16, 8, 25, 37)) }), requestOf(token)));
    expect(error.errors[0]).toMatchObject({ code: 'INVALID' });
    expect(error.getStatus()).toBe(400);
    expect(screenOf(error)).toEqual({ status: 401, code: 'TERMINAL_TOKEN_REISSUED',
      message: '2026-12-16 15:25에 토큰을 다시 받아 이 기기의 등록이 풀렸습니다(POP-ASM-001). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.' });
  });

  it('발급 없이 세대가 올랐으면(유형 변경) 시각 없이 알린다 — 이 토큰보다 먼저 받은 시각은 까닭이 아니다', async () => {
    const token = await jwt.signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.TERMINAL, tv: 1, iat: Date.UTC(2026, 11, 16, 9, 0) / 1000 });
    const error = await rejection(resolveTerminalId(jwt,
      prismaOf({ is_active: true, token_version: 2, token_issued_at: new Date(Date.UTC(2026, 11, 16, 9, 0)) }), requestOf(token)));
    expect(screenOf(error)).toEqual({ status: 401, code: 'TERMINAL_TOKEN_REISSUED',
      message: '단말 토큰이 바뀌어 이 기기의 등록이 풀렸습니다(POP-ASM-001). 관리웹에서 새 토큰을 받아 이 기기에 다시 등록하세요.' });
  });

  it('비활성 단말이면 400 INVALID — 가드에는 사용 중지를 알린다', async () => {
    const token = await jwt.signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.TERMINAL, tv: 3 });
    const error = await rejection(
      resolveTerminalId(jwt, prismaOf({ is_active: false, token_version: 3 }), requestOf(token)),
    );
    expect(error.errors[0]).toMatchObject({ code: 'INVALID' });
    expect(screenOf(error)).toMatchObject({ status: 401, code: 'TERMINAL_INACTIVE' });
  });

  it('없는 단말 · 서명이 틀린 토큰은 까닭을 알리지 않는다', async () => {
    const token = await jwt.signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.TERMINAL, tv: 1 });
    expect(await rejection(resolveTerminalId(jwt, prismaOf(null), requestOf(token)))).not.toBeInstanceOf(TerminalTokenRejected);
    const forged = await new JwtService({ secret: `${SECRET}-다른-비밀키` }).signAsync({ sub: TERMINAL_ID, typ: TOKEN_TYPE.TERMINAL, tv: 1 });
    expect(await rejection(resolveTerminalId(jwt, prismaOf({ is_active: true, token_version: 1 }), requestOf(forged))))
      .not.toBeInstanceOf(TerminalTokenRejected);
  });

  it('헤더가 없으면 null 을 낸다(던지지 않는다)', async () => {
    // 설계 미정 — 문의 054
    const resolved = await resolveTerminalId(jwt, prismaOf(null), requestOf(undefined));
    expect(resolved).toBeNull();
  });
});
