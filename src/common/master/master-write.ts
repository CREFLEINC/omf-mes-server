import { HttpStatus } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { IdempotencyService, requestFingerprint } from '../idempotency';
import type { IdempotencyConflictCode, IdempotencyContext } from '../idempotency';
import { ifMatchVersion, setEtag } from '../optimistic-lock';

/**
 * 마스터 쓰기의 공통 골격 — 멱등 흡수와 낙관적 잠금을 한 자리에 묶는다.
 *
 * 계약이 마스터 쓰기 전부에 같은 형태를 요구한다(`Idempotency-Key` 필수, 수정·전이는
 * `If-Match` 도 필수, 응답에 새 `ETag`). 컨트롤러마다 다시 쓰면 **한 곳만 빠뜨려도
 * 조용히 두 번 저장된다** — 흡수되지 않은 재전송은 오류를 내지 않는다.
 *
 * 클래스가 아니라 함수다. Nest 컨트롤러를 상속으로 묶으면 하위 클래스가
 * `IdempotencyService` 를 생성자로 넘겨줘야 해서, 배선이 오히려 늘어난다.
 */

/**
 * 멱등 흡수. 같은 키로 다시 오면 앞의 응답을 그대로 준다.
 *
 * `conflictCode` 는 **계열 봉투(`code` required)를 쓰는 오퍼레이션만** 준다 — 계약을
 * 오퍼레이션 단위로 재서 갈라야 한다. 한 컨트롤러 파일 안에서도 다르다.
 */
export async function runIdempotent<T>(
  idempotency: IdempotencyService,
  request: Request,
  successStatus: number,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  conflictCode?: IdempotencyConflictCode,
  fingerprintBody?: unknown,
  transactionOptions?: { timeout?: number; maxWait?: number },
): Promise<T> {
  const outcome = await idempotency.run(
    idempotencyContextOf(request, successStatus, conflictCode, fingerprintBody),
    (tx) => work(tx),
    transactionOptions,
  );
  return outcome.body;
}

/**
 * `runIdempotent` 가 쓰는 멱등 문맥 — 번호를 트랜잭션 밖에서 뽑는 쓰기가 채번 «전»에 `replayExisting` 으로 재전송을
 * 걸러 내고 같은 문맥으로 `run` 하게 따로 낸다.
 */
export function idempotencyContextOf(
  request: Request,
  successStatus: number,
  conflictCode?: IdempotencyConflictCode,
  fingerprintBody?: unknown,
): IdempotencyContext {
  const session = currentSession(request);
  return {
    key: String(request.headers['idempotency-key']),
    fingerprint: requestFingerprint(`${request.method} ${request.path}`, fingerprintBody ?? request.body),
    successStatus,
    ...(session === undefined ? {} : { appUserId: session.userId }),
    ...(conflictCode === undefined ? {} : { conflictCode }),
  };
}

/** 등록 서비스가 업무 트랜잭션을 여는 함수. 멱등 기록이 같은 트랜잭션에 들고, `work` 가 돌려준 값이 곧 재전송이 받을 응답이다. */
export type WriteTransaction<T> = (
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; maxWait?: number },
) => Promise<T>;

/** 멱등 기록까지 한 트랜잭션이라 업무만 재던 기본 5초보다 넉넉히 둔다. */
const CREATE_TRANSACTION = { timeout: 15_000 };

/**
 * 번호를 뽑아 전표를 만드는 등록의 멱등 흡수. `runIdempotent` 안에서 서비스가 자기 트랜잭션을 또 열면 업무만 커밋되고
 * 기록은 롤백될 수 있어, 500 을 받은 단말이 같은 키로 다시 보내면 두 번 처리된다.
 *
 * ⛔ `create` 는 검증·채번을 `transact` «밖»에서 하고, 쓰기와 응답 읽기를 «안»에서 한다. 번호가 겹치면 새 번호로
 *    `transact` 를 다시 부른다 — 앞의 멱등 기록은 함께 롤백됐다.
 */
export async function runCreateIdempotent<T>(
  idempotency: IdempotencyService,
  request: Request,
  successStatus: number,
  create: (transact: WriteTransaction<T>) => Promise<T>,
  conflictCode?: IdempotencyConflictCode,
): Promise<T> {
  const context = idempotencyContextOf(request, successStatus, conflictCode);
  const replay = await idempotency.replayExisting<T>(context);
  if (replay !== undefined) return replay.body;
  return create(async (work, options) => (await idempotency.run(context, work, { ...CREATE_TRANSACTION, ...options })).body);
}

/** 멱등 + 낙관적 잠금. 새 `version_no` 를 ETag 로 돌려준다. */
export async function runVersioned<T, K extends string>(
  idempotency: IdempotencyService,
  request: Request,
  response: Response,
  field: K,
  work: (version: number, tx: Prisma.TransactionClient) => Promise<{ versionNo: number } & Record<K, T>>,
  conflictCode?: IdempotencyConflictCode,
  /** 멱등 기록 트랜잭션의 시간 — 일이 기본 5초를 넘을 수 있는 쓰기만 준다. */
  transactionOptions?: { timeout?: number; maxWait?: number },
): Promise<T> {
  // 가드가 이 자리들에서 If-Match 를 이미 필수로 막았다(`#107`) — 여기 오면 값이 있다.
  const version = ifMatchVersion(request);
  if (version === undefined) {
    throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  }

  const result = await runIdempotent(
    idempotency,
    request,
    HttpStatus.OK,
    (tx) => work(version, tx),
    conflictCode,
    undefined,
    transactionOptions,
  );
  setEtag(response, result.versionNo);
  return result[field];
}
