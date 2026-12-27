import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import type { components } from '../../contracts/app';
import { PrismaService } from '../../prisma/prisma.service';
import { assertTerminalAppWriteScope } from '../terminal-access/terminal-app-write-scope';

type ClientEventBatch = components['schemas']['ClientEventBatch'];

/** 질의에는 품목 · 거래처 검색어가 실린다 — 진단 기록에 남기지 않는다. */
const withoutQuery = (path: string): string => path.split(/[?#]/, 1)[0];

@Controller('app/client-events')
export class ClientEventController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @Contract('POST /app/client-events')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalAppWriteScope)
  async record(@Req() request: Request, @Body() body: ClientEventBatch): Promise<void> {
    const sender = {
      app_code: body.appCode,
      app_version: body.appVersion,
      app_user_id: currentSession(request)?.userId,
      terminal_id: currentTerminal(request)?.terminalId,
    };
    await this.prisma.client_event.createMany({
      data: body.events.map((event) => ({
        ...sender,
        kind_code: event.kindCode,
        occurred_at: new Date(event.occurredAt),
        route: withoutQuery(event.route),
        message: event.message,
        stack: event.stack,
        method: event.method,
        path: event.path === undefined ? undefined : withoutQuery(event.path),
        http_status: event.httpStatus,
        duration_ms: event.durationMs,
      })),
    });
  }
}
