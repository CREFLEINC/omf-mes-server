import type { ErrorObject } from 'ajv';

import { ERROR_CODE, ErrorItem, MessageLocale } from '../errors';
import { Bound, ENUM_SHOWN, SENTENCES, Sentences } from './validation-sentences';

/**
 * ajv 오류를 계약 `ErrorItem` 으로 옮긴다.
 *
 * 계약이 `code` 값 목록을 「등」으로 열어 두었으므로, 문서가 이름 붙인 것(REQUIRED·RANGE)은
 * 그대로 쓰고 나머지 형식 위반은 `INVALID` 하나로 모은다 — 화면은 어느 칸이 왜 틀렸는지를
 * `field` 와 `message` 로 읽지, 코드를 세분해 분기하지 않는다.
 */
const RANGE_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'multipleOf',
]);

function codeFor(keyword: string): string {
  if (keyword === 'required') return ERROR_CODE.REQUIRED;
  if (RANGE_KEYWORDS.has(keyword)) return ERROR_CODE.RANGE;
  if (keyword === 'dependentRequired' || keyword === 'dependencies') return ERROR_CODE.PAIR;
  return ERROR_CODE.INVALID;
}

/**
 * `/lines/0/itemId` → `lines[0].itemId`.
 * 화면이 입력칸을 찾는 이름이므로 JSON 포인터가 아니라 프로퍼티 경로로 준다.
 */
function fieldPath(instancePath: string, extra?: string): string | undefined {
  const tokens = instancePath.split('/').filter((token) => token !== '');
  if (extra) tokens.push(extra);
  if (tokens.length === 0) return undefined;

  return tokens.reduce((acc, token) => {
    const unescaped = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (/^\d+$/.test(unescaped)) return `${acc}[${unescaped}]`;
    return acc === '' ? unescaped : `${acc}.${unescaped}`;
  }, '');
}

export function toErrorItems(errors: ErrorObject[], locale: MessageLocale = 'ko', prefix?: string): ErrorItem[] {
  const say = SENTENCES[locale];
  return errors.map((error) => {
    const missing =
      error.keyword === 'required'
        ? (error.params as { missingProperty?: string }).missingProperty
        : undefined;
    const path = fieldPath(error.instancePath, missing);
    const field = prefix && path ? `${prefix}.${path}` : (path ?? prefix);

    return {
      // 필드를 짚을 수 있으면 인라인, 못 짚으면 배너. 근거: 공유계약 G-1
      scope: field ? ('field' as const) : ('screen' as const),
      ...(field ? { field } : {}),
      code: codeFor(error.keyword),
      message: safeMessage(error, field, say),
    };
  });
}

/** 받지 않는 칸 이름은 요청이 보낸 값 그대로라 길이 제한이 없다. */
const KEY_SHOWN = 40;

/** 공용 오류 경로라 문구를 못 만들어도 400 은 그대로 나가야 한다 — 500 으로 바뀌지 않게 기본 문구로 떨어진다. */
function safeMessage(error: ErrorObject, field: string | undefined, say: Sentences): string {
  try {
    return messageFor(error, field, say) ?? say.fallback(field);
  } catch {
    return say.fallback(field);
  }
}

function isBound(keyword: string, say: Sentences): keyword is Bound {
  return Object.hasOwn(say.bound, keyword);
}

/**
 * ajv 영어 원문 대신 「무엇이 틀렸나 · 어느 칸 · 어떻게 고치나」를 담은 문구. 문구에 필요한 params 가 없으면 undefined.
 * 이 오류는 화면 입력이 아니라 요청 모양 오류라 칸 이름은 계약 칸 이름(경로) 그대로 짚는다 — 개발·지원이 바로 찾게.
 */
function messageFor(error: ErrorObject, field: string | undefined, say: Sentences): string | undefined {
  const params = (error.params ?? {}) as Record<string, unknown>;
  const limit = params.limit == null ? undefined : String(params.limit);
  const { keyword } = error;
  if (isBound(keyword, say)) return limit && say.bound[keyword](field, limit);
  switch (keyword) {
    case 'type':
      return params.type == null ? undefined : typeMessage(params.type, field, say);
    case 'required':
      return field ? say.required(field) : undefined;
    case 'uniqueItems':
      return say.uniqueItems(field);
    case 'enum':
      return Array.isArray(params.allowedValues) ? enumMessage(params.allowedValues, field, say) : undefined;
    case 'const':
      return 'allowedValue' in params ? enumMessage([params.allowedValue], field, say) : undefined;
    case 'format':
      return params.format == null ? undefined : say.format(field, String(params.format));
    case 'pattern':
      return say.pattern(field);
    // 이 두 keyword 는 instancePath 가 칸을 담은 객체를 가리킨다 — 칸 이름은 params 에 있다.
    case 'additionalProperties': {
      if (params.additionalProperty == null) return undefined;
      const key = String(params.additionalProperty);
      return say.unknownKey(inside(field, key.length > KEY_SHOWN ? `${key.slice(0, KEY_SHOWN)}…` : key));
    }
    case 'dependentRequired':
      if (params.property == null || params.missingProperty == null) return undefined;
      return say.together(inside(field, params.property), inside(field, params.missingProperty));
    default:
      return undefined;
  }
}

function typeMessage(type: unknown, field: string | undefined, say: Sentences): string {
  const types = (Array.isArray(type) ? type : String(type).split(',')).map(String);
  return say.type(field, types.filter((name) => name !== 'null'), types.includes('null'));
}

function enumMessage(allowed: unknown[], field: string | undefined, say: Sentences): string {
  const values = allowed.filter((value) => value !== null);
  const nullable = values.length < allowed.length;
  if (values.length === 0) return say.notAllowed(field, undefined, 0, nullable);
  const shown = values
    .slice(0, ENUM_SHOWN)
    .map((value) => (typeof value === 'object' ? JSON.stringify(value) : String(value)))
    .join(', ');
  return say.notAllowed(field, shown, values.length, nullable);
}

/** `fieldPath` 와 같은 표기 — 숫자 키는 `[n]` 이다. */
function inside(parent: string | undefined, name: unknown): string {
  const key = String(name);
  if (/^\d+$/.test(key)) return `${parent ?? ''}[${key}]`;
  return parent ? `${parent}.${key}` : key;
}
