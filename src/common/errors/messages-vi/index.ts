import { COMMON_VI } from './common';

/** 「한국어 문장 → 베트남어 문장」 표 — 도메인마다 파일 하나. 같은 한국어 문장은 한 표에만 적는다. */
export const MESSAGE_TABLES_VI: readonly Readonly<Record<string, string>>[] = [COMMON_VI];
