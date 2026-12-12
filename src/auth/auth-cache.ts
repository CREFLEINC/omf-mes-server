import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

import { Session } from './session.types';
import { TerminalContext } from './terminal-context';

/**
 * 로그인 세션·단말 토큰을 푼 결과를 30초 기억한다(성능 #1395 1-2 · 사용자 결정).
 * 요청마다 DB 에서 다시 풀던 것을 토큰 하나에 30초 한 번으로 줄인다.
 *
 * ⛔ 세션 결과를 바꾸는 쓰기(계정·역할·권한·데이터 범위·작업자 연결·비밀번호·단말)는 커밋 «뒤»에
 * 그 자리에서 `forget*` 을 부른다 — 30초를 기다리지 않고 다음 요청에 새 값이 보이게.
 * ⚠ 지우기는 이 프로세스 안에서만 된다. 블루-그린 전환 중 수십 초 동안 함께 뜬 다른 프로세스는
 * 옛 값을 최대 30초 더 쓴다(사용자가 받아들인 범위). DB 를 직접 고친 경우(시드·data-fix)도 같다.
 */
@Injectable()
export class AuthCache {
  readonly sessions = new TokenCache<Session>((session) => String(session.userId));
  readonly terminals = new TokenCache<TerminalContext>((terminal) => String(terminal.terminalId));

  forgetUser(appUserId: number | bigint): void {
    this.sessions.forgetOwner(String(appUserId));
  }

  /** 역할·권한처럼 여러 계정에 걸친 변경 — 누가 그 역할을 가졌는지 세지 않고 다 지운다. */
  forgetAllUsers(): void {
    this.sessions.clear();
  }

  forgetTerminal(terminalId: number | bigint): void {
    this.terminals.forgetOwner(String(terminalId));
  }
}

const TTL_MS = 30_000;
/** 메모리 상한. 넘치면 만료된 것부터, 그래도 넘치면 오래 담긴 것부터 버린다. */
const MAX_ENTRIES = 10_000;

interface Entry<V> {
  owner: string;
  value: V;
  expiresAt: number;
}

export class TokenCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  /** 지울 때마다 오른다. 읽는 사이 지우기가 끼면 그 읽기 결과를 담지 않는다 — 지우기 전 값일 수 있다. */
  private generation = 0;

  constructor(private readonly ownerOf: (value: V) => string) {}

  /**
   * 토큰 하나를 푼다. 담는 것은 푼 결과가 있을 때뿐이다 — 거절(null·예외)은 담지 않는다.
   * 담긴 값은 토큰 만료 시각을 넘기지 않는다. 같은 토큰 글자는 담을 때 이미 검증을 지났다.
   */
  async resolve(token: string, load: () => Promise<V | null>): Promise<V | null> {
    const key = digest(token);
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit !== undefined && hit.expiresAt > now) return hit.value;
    if (hit !== undefined) this.entries.delete(key);

    const generation = this.generation;
    const value = await load();
    if (value !== null && generation === this.generation) {
      this.store(key, { owner: this.ownerOf(value), value, expiresAt: Math.min(now + TTL_MS, expiryOf(token)) });
    }
    return value;
  }

  forgetToken(token: string): void {
    this.generation += 1;
    this.entries.delete(digest(token));
  }

  forgetOwner(owner: string): void {
    this.generation += 1;
    for (const [key, entry] of this.entries) {
      if (entry.owner === owner) this.entries.delete(key);
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private store(key: string, entry: Entry<V>): void {
    if (this.entries.size >= MAX_ENTRIES) {
      const now = Date.now();
      for (const [old, { expiresAt }] of this.entries) {
        if (expiresAt <= now) this.entries.delete(old);
      }
      // Map 은 넣은 순서로 돈다 — 맨 앞이 가장 오래 담긴 것이다.
      for (const old of this.entries.keys()) {
        if (this.entries.size < MAX_ENTRIES) break;
        this.entries.delete(old);
      }
    }
    this.entries.set(key, entry);
  }
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

/** JWT 의 `exp`(초) → 밀리초. 없거나 못 읽으면 무한 — 그때는 30초가 상한이다. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : Infinity;
  } catch {
    return Infinity;
  }
}
