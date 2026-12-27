import { CallHandler, ExecutionContext } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { Subject, lastValueFrom } from 'rxjs';

import { TerminalContext, attachTerminal } from '../../auth/terminal-context';
import { HeavyReadInterceptor } from './heavy-read';

describe('HeavyReadInterceptor — 관리웹의 무거운 조회 줄 세우기', () => {
  const setup = () => {
    const interceptor = new HeavyReadInterceptor();
    const started: string[] = [];
    const call = (name: string, terminal = false) => {
      const request = {};
      if (terminal) attachTerminal(request as never, { terminalId: 7n } as TerminalContext);
      const response = new EventEmitter();
      const work = new Subject<string>();
      const context = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ExecutionContext;
      const handler: CallHandler = {
        handle: () => {
          started.push(name);
          return work;
        },
      };
      const result = interceptor.intercept(context, handler).then((stream) => lastValueFrom(stream));
      result.catch(() => undefined);
      return { response, work, result };
    };
    return { started, call };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('⭐ 둘까지만 함께 돌고, 하나가 끝나면 먼저 온 순서로 이어 돈다', async () => {
    const { started, call } = setup();
    const a = call('a');
    call('b');
    call('c');
    call('d');
    await settle();
    expect(started).toEqual(['a', 'b']);

    a.work.next('끝');
    a.work.complete();
    expect(await a.result).toBe('끝');
    await settle();
    expect(started).toEqual(['a', 'b', 'c']);
  });

  it('⭐ 오류로 끝나도 자리를 돌려준다', async () => {
    const { started, call } = setup();
    const [a, b] = [call('a'), call('b')];
    call('c');
    call('d');
    await settle();
    a.work.error(new Error('DB'));
    b.work.error(new Error('DB'));
    await settle();
    expect(started).toEqual(['a', 'b', 'c', 'd']);
  });

  it('⭐ 기다리다 끊긴 요청은 돌리지 않고, 뒤 요청이 그 차례를 받는다', async () => {
    const { started, call } = setup();
    const a = call('a');
    call('b');
    const gone = call('c');
    call('d');
    await settle();
    gone.response.emit('close');
    a.work.complete();
    await settle();
    expect(started).toEqual(['a', 'b', 'd']);
  });

  it('도는 중에 끊겨도 처리가 끝날 때까지 자리를 비우지 않는다 — DB 는 아직 그 질의를 돌고 있다', async () => {
    const { started, call } = setup();
    const a = call('a');
    call('b');
    call('c');
    await settle();
    a.response.emit('close');
    await settle();
    expect(started).toEqual(['a', 'b']);
  });

  it('⭐ 단말은 줄이 차 있어도 바로 돈다', async () => {
    const { started, call } = setup();
    call('a');
    call('b');
    call('c');
    await settle();
    call('pop', true);
    await settle();
    expect(started).toEqual(['a', 'b', 'pop']);
  });
});
