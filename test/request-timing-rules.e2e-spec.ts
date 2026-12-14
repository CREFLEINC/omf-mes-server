import { Controller, Get, INestApplication, InternalServerErrorException, Param } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';

import { configureRequestTiming } from '../src/common/http/request-timing';

@Controller('probe')
class ProbeController {
  @Get('fast')
  fast(): string {
    return 'ok';
  }

  @Get('slow')
  async slow(): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return 'ok';
  }

  @Get('boom')
  boom(): never {
    throw new InternalServerErrorException();
  }

  @Get('items/:itemId')
  item(@Param('itemId') itemId: string): string {
    return itemId;
  }
}

@Controller('health')
class HealthProbeController {
  @Get()
  health(): string {
    return 'ok';
  }
}

interface Line {
  type: string;
  method: string;
  route: string;
  status?: number;
  count?: number;
  errors?: number;
  p95?: number;
  max?: number;
}

describe('요청 시간 기록', () => {
  let app: INestApplication;
  let lines: Line[];
  let writeSpy: jest.SpyInstance;

  async function boot(env: NodeJS.ProcessEnv): Promise<void> {
    const moduleRef = await Test.createTestingModule({ controllers: [ProbeController, HealthProbeController] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    configureRequestTiming(app, 'api', env);
    await app.init();
  }

  beforeEach(() => {
    lines = [];
    const original = process.stdout.write.bind(process.stdout);
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
      const text = String(chunk);
      if (text.startsWith('{"type":"http_')) {
        lines.push(JSON.parse(text) as Line);
        return true;
      }
      return original(chunk as string, ...(rest as []));
    });
  });

  afterEach(async () => {
    await app.close();
    writeSpy.mockRestore();
  });

  const slowLines = (): Line[] => lines.filter((line) => line.type === 'http_slow');
  const minuteLines = (): Line[] => lines.filter((line) => line.type === 'http_minute');

  it('기준보다 빠른 요청은 개별 줄이 없고 1분 요약에만 든다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '1000' });
    await request(app.getHttpServer()).get('/api/probe/fast').expect(200);

    expect(slowLines()).toEqual([]);
    expect(minuteLines()).toEqual([expect.objectContaining({ method: 'GET', route: '/api/probe/fast', count: 1, errors: 0 })]);
  });

  it('기준을 넘은 요청은 개별 줄로 남는다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '30' });
    await request(app.getHttpServer()).get('/api/probe/slow').expect(200);
    await request(app.getHttpServer()).get('/api/probe/fast').expect(200);

    expect(slowLines()).toEqual([expect.objectContaining({ route: '/api/probe/slow', status: 200 })]);
  });

  it('5xx 는 빨라도 개별 줄이고 요약의 errors 에 든다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '1000' });
    await request(app.getHttpServer()).get('/api/probe/boom').expect(500);

    expect(slowLines()).toEqual([expect.objectContaining({ route: '/api/probe/boom', status: 500 })]);
    expect(minuteLines()).toEqual([expect.objectContaining({ route: '/api/probe/boom', errors: 1 })]);
  });

  it('번호가 달라도 경로 틀 하나로 묶이고, 주소의 값은 남지 않는다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '0' });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    for (const id of ['101', '202']) {
      await fetch(`http://127.0.0.1:${port}/api/probe/items/${id}?secret=abc`);
    }
    await app.close();

    expect(slowLines().map((line) => line.route)).toEqual(['/api/probe/items/:itemId', '/api/probe/items/:itemId']);
    expect(minuteLines()).toEqual([expect.objectContaining({ route: '/api/probe/items/:itemId', count: 2 })]);
    expect(JSON.stringify(lines)).not.toMatch(/items\/(101|202)|secret/);
  });

  it('라우터에 닿지 못한 주소는 한 키로 모인다 — 아무 주소나 보내도 키가 늘지 않는다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '1000' });
    await request(app.getHttpServer()).get('/api/nothing/1').expect(404);
    await request(app.getHttpServer()).get('/api/nothing/2').expect(404);

    expect(new Set(minuteLines().map((line) => line.route))).toEqual(new Set(['(no route)']));
  });

  it('health 는 세지 않는다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '0' });
    await request(app.getHttpServer()).get('/api/health').expect(200);
    await app.close();

    expect(lines.filter((line) => line.route === '/api/health')).toEqual([]);
  });

  it('응답 전에 끊은 요청은 499 로 개별 줄에 남는다', async () => {
    await boot({ REQUEST_LOG_SLOW_MS: '1000' });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => {
      const client = httpRequest({ port, path: '/api/probe/slow' });
      client.on('error', () => undefined);
      client.end();
      setTimeout(() => {
        client.destroy();
        setTimeout(resolve, 100);
      }, 10);
    });

    expect(slowLines()).toEqual([expect.objectContaining({ route: '/api/probe/slow', status: 499 })]);
  });

  it('REQUEST_LOG=off 면 아무것도 달지 않는다', async () => {
    await boot({ REQUEST_LOG: 'off', REQUEST_LOG_SLOW_MS: '0' });
    await request(app.getHttpServer()).get('/api/probe/fast').expect(200);
    await app.close();

    expect(lines).toEqual([]);
  });
});
