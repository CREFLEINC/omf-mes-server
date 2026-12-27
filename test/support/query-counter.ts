import { PrismaClient } from '@prisma/client';
import { setTimeout } from 'node:timers/promises';

import { PrismaService } from '../../src/prisma/prisma.service';

/** 묶어 보낸 값의 개수만 다른 문장은 같은 문장이다 — `IN ($1,$2)` 와 `IN ($1)`, 여러 줄 `VALUES`. */
const shapeOf = (sql: string): string => sql
  .replace(/\$\d+/g, '?')
  .replace(/\(\?(?:\s*,\s*\?)+\)/g, '(?)')
  .replace(/\(\?\)(?:\s*,\s*\(\?\))+/g, '(?)')
  .replace(/\s+/g, ' ');

/** 앱의 `PrismaService` 자리에 넣어 요청 하나가 보낸 문장을 종류별로 센다. */
export class QueryCounter {
  private readonly client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
  private counts = new Map<string, number>();

  constructor() {
    this.client.$on('query', ({ query }) => {
      const shape = shapeOf(query);
      this.counts.set(shape, (this.counts.get(shape) ?? 0) + 1);
    });
  }

  get prisma(): PrismaService { return this.client as unknown as PrismaService; }

  async during(work: () => Promise<unknown>): Promise<ReadonlyMap<string, number>> {
    this.counts = new Map();
    await work();
    await setTimeout(20); // 문장 알림은 응답보다 조금 늦게 온다.
    return this.counts;
  }

  close(): Promise<void> { return this.client.$disconnect(); }
}
