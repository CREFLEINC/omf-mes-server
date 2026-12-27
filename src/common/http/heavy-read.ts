import { CallHandler, ExecutionContext, NestInterceptor, UseInterceptors } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, finalize } from 'rxjs';

import { currentTerminal } from '../../auth/terminal-context';

/**
 * 동시에 도는 무거운 관리웹 조회 수. 관리자 넷이 ERP W/O 화면을 함께 열면(조회 28개) DB 연결이 모두 묶여 POP 까지 기다리다
 * 500 이 났다(1년 치 시험). 둘로 두면 화면은 차례로 열리고 POP 은 그대로다.
 */
const MAX_RUNNING = 2;

/**
 * 관리웹의 무거운 조회를 줄 세운다. 단말(POP · PDA)은 기다리지 않는다 — 같은 경로를 창고 POP 도 부른다.
 *
 * ⛔ 자리는 응답이 끊길 때가 아니라 «처리가 끝날 때» 돌려준다. 브라우저가 끊어도 DB 는 그 질의를 끝까지 돈다.
 */
export class HeavyReadInterceptor implements NestInterceptor {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    if (currentTerminal(http.getRequest<Request>()) !== undefined) return next.handle();
    await this.enter(http.getResponse<Response>());
    return next.handle().pipe(finalize(() => this.leave()));
  }

  /** 기다리다 끊긴 요청은 줄에서 빠지고 이 약속은 끝나지 않는다 — 받을 사람이 없어 처리도 응답도 하지 않는다. */
  private enter(response: Response): Promise<void> {
    if (this.running < MAX_RUNNING) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const start = (): void => {
        response.off('close', giveUp);
        resolve();
      };
      const giveUp = (): void => {
        this.waiting.splice(this.waiting.indexOf(start), 1);
      };
      response.once('close', giveUp);
      this.waiting.push(start);
    });
  }

  /** 기다리는 요청이 있으면 자리를 그대로 넘긴다. */
  private leave(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.running -= 1;
    else next();
  }
}

/** 한 서버의 무거운 조회가 자리를 함께 쓴다. */
const shared = new HeavyReadInterceptor();

export const HeavyRead = (): MethodDecorator => UseInterceptors(shared);
