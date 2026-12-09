import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { MESSAGE_TABLES_VI } from '.';

const SRC = join(__dirname, '../../..');

/** 표 자신과 테스트를 뺀 코드 전체. */
function sourceText(): string {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => /(?<!\.spec|\.d)\.ts$/.test(file) && !file.includes('messages-vi'))
    .map((file) => readFileSync(join(SRC, file), 'utf8'))
    .join('\n');
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 코드에 그 문장이 글자열 하나로 있는가 — 값 자리(`{0}`)는 템플릿의 `${…}` 한 자리와 맞춘다. */
function inSource(source: string, ko: string): boolean {
  const fixed = ko.split(/\{\d+\}/);
  if (fixed.length === 1) return ["'", '`', '"'].some((quote) => source.includes(quote + ko + quote));
  return new RegExp(`\`${fixed.map(escaped).join(String.raw`\$\{(?:[^{}]|\{[^{}]*\})*\}`)}\``).test(source);
}

const slots = (text: string): string[] => [...text.matchAll(/\{(\d+)\}/g)].map((slot) => slot[1]);

describe('베트남어 문구 표', () => {
  const entries = MESSAGE_TABLES_VI.flatMap((table) => Object.entries(table));

  it('표의 한국어 문장이 모두 코드에 그대로 있다 — 코드 문장이 바뀌면 번역이 조용히 빠지지 않게', () => {
    const source = sourceText();
    expect(entries.map(([ko]) => ko).filter((ko) => !inSource(source, ko))).toEqual([]);
  });

  it('베트남어 문장은 한국어 문장에 있는 값 자리만 쓰고, 같은 한국어 문장을 두 표에 적지 않는다', () => {
    expect(entries.filter(([ko, vi]) => slots(vi).some((slot) => !slots(ko).includes(slot))).map(([ko]) => ko)).toEqual([]);
    expect(entries.length).toBe(new Set(entries.map(([ko]) => ko)).size);
  });
});
