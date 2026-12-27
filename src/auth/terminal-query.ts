import type { Request } from 'express';

import { outOfTerminalScope } from './terminal-access';

/** 질의의 공장을 단말 공장으로 덮어쓴다 — 남의 공장을 적어 오면 막는다. */
export function requirePlantQuery(request: Request, plantId: bigint): void {
  const query = request.query as Record<string, unknown>;
  if (query.plantId !== undefined && positiveId(query.plantId) !== plantId) throw outOfTerminalScope();
  forceQuery(request, { plantId: Number(plantId) });
}

/** 질의 칸을 덮어쓴다 — `undefined` 는 그 칸을 지운다. */
export function forceQuery(request: Request, values: Record<string, unknown>): void {
  const query = { ...(request.query as Record<string, unknown>), ...values };
  for (const key of Object.keys(values)) if (values[key] === undefined) delete query[key];
  Object.defineProperty(request, 'query', { value: query, writable: true, configurable: true });
}

export function positiveId(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const id = BigInt(text);
  return id > 0n && id < 9223372036854775808n ? id : null;
}

export function nonempty(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}
