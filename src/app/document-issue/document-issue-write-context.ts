import { HttpStatus, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { Request } from "express";

import { currentSession } from "../../auth/session-resolver.service";
import { currentTerminal } from "../../auth/terminal-context";
import { resolveTerminalContext } from "../../auth/terminal-token";
import type { TerminalWorkerAuditActor } from "../../audit/terminal-worker-audit";
import { ContractException, ERROR_CODE, field } from "../../common/errors";
import {
  IdempotencyContext,
  requestFingerprint,
} from "../../common/idempotency";
import { PrismaService } from "../../prisma/prisma.service";

export type DocumentIssueWriteContext = IdempotencyContext & {
  appUserId?: number;
  workerNo?: string;
  terminalId: bigint | null;
  /** 단말의 작업 창고 — 라벨 공정이 없는 창고 단말은 이 창고에 있는 LOT 만 낸다. */
  terminalWarehouseId?: bigint | null;
  terminalAudit?: Omit<TerminalWorkerAuditActor, 'workerId'>;
};

export async function documentIssueWriteContext(
  request: Request,
  jwt: JwtService,
  prisma: PrismaService,
): Promise<DocumentIssueWriteContext> {
  const session = currentSession(request);
  const terminal = currentTerminal(request);
  if (session === undefined && terminal === undefined)
    throw new UnauthorizedException("로그인이 필요합니다.");
  // 계정 세션에 단말 토큰이 함께 온 요청은 기본 창고로 본다 — 작업 창고 헤더는 단말 요청에서만 쓴다.
  const device = terminal ?? await resolveTerminalContext(jwt, prisma, request);
  const terminalId = device?.terminalId ?? null;
  const workerNo = optionalWorkerNo(
    request.headers["x-worker-no"],
    terminal !== undefined || terminalId !== null,
  );
  if (terminal !== undefined && workerNo === undefined)
    throw workerError(ERROR_CODE.REQUIRED, "작업자 사번이 필요합니다.");
  const key = String(request.headers["idempotency-key"]);
  return {
    key,
    appUserId: session?.userId,
    workerNo,
    terminalId,
    terminalWarehouseId: device?.warehouseId ?? null,
    terminalAudit: terminal === undefined || workerNo === undefined ? undefined : {
      workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId,
      correlationId: key, operationKey: 'POST /app/document-issues',
    },
    successStatus: HttpStatus.CREATED,
    fingerprint: requestFingerprint(`${request.method} ${request.path}`, {
      body: request.body,
      query: request.query,
      actor: {
        appUserId: session?.userId ?? null,
        workerNo: workerNo ?? null,
        terminalId: terminalId?.toString() ?? null,
      },
    }),
  };
}

function optionalWorkerNo(
  value: string | string[] | undefined,
  required: boolean,
): string | undefined {
  if (value === undefined) {
    if (required)
      throw workerError(ERROR_CODE.REQUIRED, "작업자 사번이 필요합니다.");
    return undefined;
  }
  if (typeof value !== "string" || (required && value.trim() === ""))
    throw workerError(ERROR_CODE.REQUIRED, "작업자 사번이 필요합니다.");
  if (value.length > 50)
    throw workerError(ERROR_CODE.RANGE, "작업자 사번은 50자 이하여야 합니다.");
  return value;
}

function workerError(code: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [
    field("X-Worker-No", code, message),
  ]);
}
